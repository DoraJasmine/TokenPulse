use std::borrow::Cow;
use std::convert::Infallible;
use std::net::SocketAddrV4;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::http::Method;
use axum::http::StatusCode;
use axum::http::Uri;
use axum::http::header::{self, HeaderValue};
use axum::http::uri::Authority;
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use futures_util::stream::{self, Stream, StreamExt};
use rust_embed::RustEmbed;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::ccswitch;
use crate::extensions;
use crate::kimi_config;
use crate::kimi_sessions;
use crate::quota::{self, QuotaService};
use crate::remote_node::{self, RemoteNodeService};
use crate::remote_provision;
use crate::sync::{self, SyncService};
use crate::usage::{self, UsageState};

#[derive(RustEmbed)]
#[folder = "../../frontend/dist/"]
struct Frontend;

pub(crate) struct AppState {
    pub usage: UsageState,
    pub quota: Arc<QuotaService>,
    pub sync: Arc<SyncService>,
    pub remote_node: Arc<RemoteNodeService>,
    pub updater: Arc<crate::updater::UpdateManager>,
    pub shutdown: CancellationToken,
}

#[allow(clippy::too_many_lines)]
pub(super) fn router(
    address: SocketAddrV4,
    shutdown: CancellationToken,
    usage: UsageState,
    quota: Arc<QuotaService>,
    sync: Arc<SyncService>,
    remote_node: Arc<RemoteNodeService>,
) -> Router {
    Router::new()
        .route("/", get(|| async { serve_file("index.html") }))
        .route("/usage", get(|| async { serve_file("index.html") }))
        .route("/quota", get(|| async { serve_file("index.html") }))
        .route("/sessions", get(|| async { serve_file("index.html") }))
        .route(
            "/sessions/{tool}/{id}",
            get(|| async { serve_file("index.html") }),
        )
        .route("/extensions", get(|| async { serve_file("index.html") }))
        .route("/settings", get(|| async { serve_file("index.html") }))
        .route("/mcp", get(|| async { serve_file("index.html") }))
        .route("/skills", get(|| async { serve_file("index.html") }))
        .route("/tools", get(|| async { serve_file("index.html") }))
        .route("/sync", get(|| async { serve_file("index.html") }))
        .route("/assets/{*path}", get(asset))
        .route("/tools/{*path}", get(tool_asset))
        .route("/favicon.svg", get(|| async { serve_file("favicon.svg") }))
        .route(
            "/tool-claude.svg",
            get(|| async { serve_file("tool-claude.svg") }),
        )
        .route(
            "/tool-kimi.svg",
            get(|| async { serve_file("tool-kimi.svg") }),
        )
        .route(
            "/tool-deepseek.svg",
            get(|| async { serve_file("tool-deepseek.svg") }),
        )
        .route(
            "/tool-antigravity.svg",
            get(|| async { serve_file("tool-antigravity.svg") }),
        )
        .route(
            "/tool-cursor.svg",
            get(|| async { serve_file("tool-cursor.svg") }),
        )
        .route("/api/health", get(health))
        .route("/api/version-check", get(crate::updater::version_check_get))
        .route("/api/update/start", post(crate::updater::update_start_post))
        .route("/api/update/status", get(crate::updater::update_status_get))
        .route("/api/admin/shutdown", post(admin_shutdown))
        .route("/api/events", get(events))
        .route("/api/usage/meta", get(usage::meta))
        .route("/api/usage/query", get(usage::query))
        .route("/api/usage/records", get(usage::records))
        .route("/api/usage/refresh", post(usage::refresh))
        .route("/api/sessions", get(usage::sessions))
        .route("/api/sessions/preview", get(usage::session_preview))
        .route(
            "/api/sessions/kimi/archive",
            post(kimi_sessions::archive_post),
        )
        .route(
            "/api/sessions/kimi/unarchive",
            post(kimi_sessions::unarchive_post),
        )
        .route(
            "/api/sessions/kimi/delete",
            post(kimi_sessions::delete_post),
        )
        .route(
            "/api/sessions/kimi/delete-workspace",
            post(kimi_sessions::delete_workspace_post),
        )
        .route("/api/extensions", get(extensions::extensions_get))
        .route(
            "/api/extensions/devices",
            get(extensions::extensions_devices_get),
        )
        .route(
            "/api/extensions/wsl/{distro}",
            get(extensions::extensions_wsl_get),
        )
        .route(
            "/api/extensions/mcp/upsert",
            post(extensions::mcp_upsert_post),
        )
        .route(
            "/api/extensions/mcp/toggle",
            post(extensions::mcp_toggle_post),
        )
        .route(
            "/api/extensions/mcp/delete",
            post(extensions::mcp_delete_post),
        )
        .route(
            "/api/extensions/mcp/health",
            post(extensions::mcp_health_post),
        )
        .route(
            "/api/extensions/skills/content",
            get(extensions::skill_read_get),
        )
        .route(
            "/api/extensions/skills/save",
            post(extensions::skill_save_post),
        )
        .route(
            "/api/extensions/skills/distribute",
            post(extensions::skill_distribute_post),
        )
        .route(
            "/api/extensions/skills/import",
            post(extensions::skill_import_post),
        )
        .route(
            "/api/extensions/skills/delete",
            post(extensions::skill_delete_post),
        )
        .route("/api/quota", get(quota::quota_get))
        .route("/api/quota/refresh", post(quota::quota_refresh_post))
        .route(
            "/api/quota/historical/remove",
            post(quota::quota_historical_remove_post),
        )
        .route("/api/quota/consumption", get(quota::quota_consumption_get))
        .route("/api/quota/samples", get(quota::quota_samples_get))
        .route("/api/quota/capacity/history", get(quota::quota_history_get))
        .route(
            "/api/quota/capacity/calibration",
            post(quota::quota_calibration_post),
        )
        .route(
            "/api/quota/estimation-sources",
            put(quota::quota_estimation_sources_put),
        )
        .route("/api/sync", get(sync::get).post(sync::start))
        .route("/api/sync/settings", put(sync::put))
        .route("/api/sync/cancel", post(sync::cancel))
        .route("/api/sync/test", post(sync::test))
        .route("/api/sync/manifests", get(sync::manifests_get))
        .route(
            "/api/sync/manifests/apply",
            post(sync::manifests_apply_post),
        )
        .route("/api/remote-node", get(remote_node::status_get))
        .route("/api/remote-node/config", post(remote_node::config_post))
        .route(
            "/api/remote-node/rotate-token",
            post(remote_node::rotate_token_post),
        )
        .route("/api/remote-node/peers", put(remote_node::peers_put))
        .route(
            "/api/remote-node/peer-state",
            patch(remote_node::peer_state_patch),
        )
        .route(
            "/api/remote-node/sync",
            post(remote_node::sync_summaries_post),
        )
        .route(
            "/api/remote-node/provision",
            post(remote_provision::provision_post),
        )
        .route(
            "/api/remote-node/provision/status",
            get(remote_provision::provision_status_get),
        )
        .route(
            "/api/remote-node/upgrade-wsl",
            post(remote_provision::upgrade_wsl_post),
        )
        .route(
            "/api/ssh/install-key",
            post(remote_provision::install_ssh_key_post),
        )
        .route(
            "/api/ssh/config-hosts",
            get(remote_provision::ssh_config_hosts_get),
        )
        .route(
            "/api/remote-node/peer/{device}/retry",
            post(remote_node::peer_retry_post),
        )
        .route(
            "/api/remote-node/peer/{device}/sessions",
            get(remote_node::peer_sessions_get),
        )
        .route(
            "/api/remote-node/peer/{device}/sessions/preview",
            get(remote_node::peer_session_preview_get),
        )
        .route(
            "/api/remote-node/peer/{device}/extensions",
            get(remote_node::peer_extensions_get),
        )
        .route(
            "/api/remote-node/peer/{device}/quota",
            get(remote_node::peer_quota_get),
        )
        .route(
            "/api/remote-node/peer/{device}/quota/samples",
            get(remote_node::peer_quota_samples_get),
        )
        .route(
            "/api/remote-node/peer/{device}/quota/config",
            get(remote_node::peer_quota_config_get).post(remote_node::peer_quota_config_post),
        )
        .route("/api/kimi-config", get(kimi_config::config_get))
        .route(
            "/api/kimi-config/provider",
            post(kimi_config::provider_upsert_post),
        )
        .route(
            "/api/kimi-config/provider/delete",
            post(kimi_config::provider_delete_post),
        )
        .route(
            "/api/kimi-config/model",
            post(kimi_config::model_upsert_post),
        )
        .route(
            "/api/kimi-config/model/delete",
            post(kimi_config::model_delete_post),
        )
        .route(
            "/api/kimi-config/defaults",
            post(kimi_config::defaults_post),
        )
        .route("/api/kimi-config/catalog", get(kimi_config::catalog_get))
        .route(
            "/api/kimi-config/catalog/prices",
            get(kimi_config::catalog_prices_get),
        )
        .route(
            "/api/kimi-config/catalog/refresh",
            post(kimi_config::catalog_refresh_post),
        )
        .route("/api/ccswitch/status", get(ccswitch::status_get))
        .route("/api/ccswitch/settings", put(ccswitch::settings_put))
        .route("/api/ccswitch/sync", post(ccswitch::sync_post))
        .route("/api/ccswitch/reset", post(ccswitch::reset_post))
        .route(
            "/api/ccswitch/watermark-reset",
            post(ccswitch::watermark_reset_post),
        )
        .route("/api/wsl/distros", get(usage::wsl_distros_get))
        .route("/api/settings", get(usage::settings_get))
        .route("/api/settings/app", put(usage::app_settings_put))
        .route("/api/settings/wsl", put(usage::wsl_settings_put))
        .route("/api/settings/pricing", put(usage::pricing_put))
        .route("/api/settings/ui", put(usage::ui_settings_put))
        .route(
            "/api/workspace-aliases",
            get(usage::workspace_aliases_get).put(usage::workspace_aliases_put),
        )
        .with_state(Arc::new(AppState {
            usage,
            quota,
            sync,
            remote_node,
            updater: Arc::new(crate::updater::UpdateManager::new()),
            shutdown,
        }))
        .layer(middleware::from_fn_with_state(address, loopback_only))
}

async fn loopback_only(
    State(address): State<SocketAddrV4>,
    request: Request,
    next: Next,
) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<Authority>().ok());
    let is_local = |authority: &Authority| {
        authority.host() == "127.0.0.1" && authority.port_u16().unwrap_or(80) == address.port()
    };
    if !host.as_ref().is_some_and(is_local) || !request.uri().authority().is_none_or(is_local) {
        return (
            StatusCode::MISDIRECTED_REQUEST,
            "Use the server's loopback URL",
        )
            .into_response();
    }

    // CSRF protection: block cross-origin browser writes while allowing headless CLI requests without Origin.
    if matches!(
        *request.method(),
        Method::POST | Method::PUT | Method::DELETE | Method::PATCH
    ) {
        if let Some(origin) = request.headers().get(header::ORIGIN) {
            let allowed = origin
                .to_str()
                .ok()
                .and_then(|raw| raw.parse::<Uri>().ok())
                .and_then(|uri| uri.authority().cloned())
                .is_some_and(|auth| is_local(&auth));
            if !allowed {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({ "error": "forbidden_origin" })),
                )
                    .into_response();
            }
        }
    }

    let api = request.uri().path().starts_with("/api/");
    let mut response = next.run(request).await;
    if api && !response.headers().contains_key(header::CACHE_CONTROL) {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        ),
    );
    response
}

async fn asset(Path(path): Path<String>) -> Response {
    serve_file(&format!("assets/{path}"))
}

async fn tool_asset(Path(path): Path<String>) -> Response {
    serve_file(&format!("tools/{path}"))
}

fn serve_file(path: &str) -> Response {
    let Some(file) = Frontend::get(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let content_type = mime_guess::from_path(path).first_or_octet_stream();
    let body = match file.data {
        Cow::Borrowed(data) => Bytes::from_static(data),
        Cow::Owned(data) => Bytes::from(data),
    };
    ([(header::CONTENT_TYPE, content_type.as_ref())], body).into_response()
}

async fn health() -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "ok": true,
            "mode": "single-process",
            "pid": std::process::id(),
        })),
    )
}

async fn admin_shutdown(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.shutdown.cancel();
    Json(json!({ "ok": true, "stopping": true }))
}

async fn events(
    State(state): State<Arc<AppState>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let mut updates = state.usage.subscribe();
    let revision = updates.borrow_and_update().revision.clone();
    let hello = live_event("hello", &revision);
    let sync_progress = stream::unfold(state.sync.subscribe(), |mut progress| async move {
        progress.changed().await.ok()?;
        let phase = *progress.borrow_and_update();
        let event = Event::default()
            .event("sync-progress")
            .data(json!({ "stage": phase }).to_string());
        Some((Ok(event), progress))
    });
    let changed = stream::unfold(
        (updates, revision),
        |(mut updates, mut revision)| async move {
            loop {
                updates.changed().await.ok()?;
                let next = updates.borrow_and_update().revision.clone();
                if next != revision {
                    revision = next;
                    return Some((
                        Ok(live_event("usage-updated", &revision)),
                        (updates, revision),
                    ));
                }
            }
        },
    );
    let fine_events = stream::unfold(state.usage.subscribe_events(), |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok((name, data)) => {
                    let event = Event::default().event(name).data(data);
                    return Some((Ok(event), rx));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    let stream = stream::iter([Ok(hello)])
        .chain(stream::select(
            stream::select(changed, sync_progress),
            fine_events,
        ))
        .take_until(state.shutdown.clone().cancelled_owned());

    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
}

fn live_event(name: &'static str, revision: &str) -> Event {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    Event::default()
        .event(name)
        .data(json!({ "revision": revision, "at": at }).to_string())
}
