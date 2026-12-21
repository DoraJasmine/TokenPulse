//! The loopback HTTP server shared by the desktop and CLI.

use std::io;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

mod app_settings;
pub mod ccswitch;
mod device_visibility;
mod extensions;
mod http_download;
mod kimi_config;
mod kimi_sessions;
pub mod ops;
mod quota;
mod remote_node;
mod remote_provision;
mod routes;
mod session_preview;
mod sync;
mod ui_settings;
mod updater;
mod usage;
mod usage_cache;
mod usage_paths;
mod usage_perf;
pub mod usage_query;
mod watcher;

struct TrayTooltip {
    key: (String, u64, chrono::NaiveDate, String),
    text: String,
}

/// A running HTTP server. Dropping the handle initiates shutdown.
pub struct LocalServer {
    tray: std::sync::Mutex<Option<TrayTooltip>>,
    address: SocketAddrV4,
    data_dir: std::path::PathBuf,
    usage: usage::UsageState,
    shutdown: CancellationToken,
    cmd_tx: Option<tokio::sync::mpsc::UnboundedSender<usage::WorkerCommand>>,
    task: JoinHandle<io::Result<()>>,
}

impl LocalServer {
    /// Start listening on IPv4 loopback. Port zero requests an available port.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the socket cannot be bound or its address read.
    pub async fn start(port: u16) -> io::Result<Self> {
        let _ = usage_paths::migrate_legacy_data_dir();
        Self::start_with(port, usage::Options::from_env().map_err(io::Error::other)?).await
    }

    async fn start_with(port: u16, options: usage::Options) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, listener.local_addr()?.port());
        let shutdown = CancellationToken::new();
        let (usage, worker) =
            tokio::task::spawn_blocking(move || usage::UsageState::initialize(options))
                .await
                .map_err(io::Error::other)?
                .map_err(io::Error::other)?;
        let cmd_tx = usage.command_sender();
        let quota = quota::QuotaService::new(usage.clone());
        let sampler = (!usage.is_legacy())
            .then(|| tokio::spawn(Arc::clone(&quota).run_sampler(shutdown.clone())));
        let worker =
            worker.map(|worker| tokio::spawn(worker.run(shutdown.clone(), usage.sender())));
        let sync = sync::SyncService::new(usage.clone(), shutdown.clone());
        let sync_worker = (!usage.is_legacy()).then(|| tokio::spawn(Arc::clone(&sync).run()));
        let ccswitch_worker = (!usage.is_legacy())
            .then(|| tokio::spawn(ccswitch::run_scheduler(usage.clone(), shutdown.clone())));
        let remote_node = remote_node::RemoteNodeService::new(
            usage.clone(),
            Arc::clone(&quota),
            shutdown.clone(),
        );
        let _ = remote_node.sync_with_settings().await;
        remote_node.sync_tunnels();
        let remote_summary_worker =
            (!usage.is_legacy()).then(|| tokio::spawn(Arc::clone(&remote_node).run_summary_sync()));
        let data_dir = usage.snapshot().data_dir;
        let router = routes::router(
            address,
            shutdown.clone(),
            usage.clone(),
            quota,
            sync,
            Arc::clone(&remote_node),
        );
        let signal = shutdown.clone();

        let url_str = format!("http://{address}");
        ops::write_runtime_state(&data_dir, address.port(), &url_str);
        let state_dir = data_dir.clone();

        let task = tokio::spawn(async move {
            let result = axum::serve(listener, router)
                .with_graceful_shutdown(signal.clone().cancelled_owned())
                .await;
            signal.cancel();
            remote_node.stop_listener().await;
            ops::clear_runtime_state(&state_dir);
            if let Some(worker) = worker {
                worker.await.map_err(io::Error::other)?;
            }
            if let Some(sampler) = sampler {
                sampler.await.map_err(io::Error::other)?;
            }
            if let Some(sync_worker) = sync_worker {
                sync_worker.await.map_err(io::Error::other)?;
            }
            if let Some(ccswitch_worker) = ccswitch_worker {
                ccswitch_worker.await.map_err(io::Error::other)?;
            }
            if let Some(remote_summary_worker) = remote_summary_worker {
                remote_summary_worker.await.map_err(io::Error::other)?;
            }
            result
        });

        Ok(Self {
            tray: std::sync::Mutex::new(None),
            address,
            data_dir,
            usage,
            shutdown,
            cmd_tx,
            task,
        })
    }

    /// Return the resolved data directory used by this server instance.
    #[must_use]
    pub fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    /// Return a clone of the server's graceful shutdown token (triggered by `/api/admin/shutdown` or self-update).
    #[must_use]
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }

    /// Build a compact single-line tray tooltip summarizing today's usage.
    #[must_use]
    #[allow(clippy::cast_precision_loss)]
    pub fn today_tray_tooltip(&self) -> String {
        let query = self.usage.query();
        let app = app_settings::AppSettings::load_from_dir(&self.data_dir).unwrap_or_default();
        let key = (
            self.usage.status().revision,
            query.peer_cache().map_or(0, sync::PeerCache::generation),
            chrono::Local::now().date_naive(),
            app.currency,
        );
        if let Some(hit) = self
            .tray
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .filter(|hit| hit.key == key)
        {
            return hit.text.clone();
        }
        let Ok(summary) = query.shared_summary(&usage_query::UsageQuery {
            range: Some("today".to_owned()),
            device: Some("all".to_owned()),
            ..usage_query::UsageQuery::default()
        }) else {
            return "TokenPulse".to_owned();
        };
        let totals = summary.get("totals");
        let tokens = totals
            .and_then(|t| t.get("totalTokens"))
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        let cost_cny = totals
            .and_then(|t| t.get("costCny"))
            .and_then(serde_json::Value::as_f64)
            .unwrap_or(0.0);

        let fx = query
            .current_pricing()
            .map_or(6.67, |p| p.effective_fx_rate().max(0.01));
        let cost_str = if key.3.eq_ignore_ascii_case("USD") {
            format!("${:.2}", cost_cny / fx)
        } else {
            format!("¥{cost_cny:.2}")
        };
        let tok_str = if tokens >= 1_000_000 {
            format!("{:.1}M", (tokens as f64) / 1_000_000.0)
        } else if tokens >= 1_000 {
            format!("{:.1}K", (tokens as f64) / 1_000.0)
        } else {
            tokens.to_string()
        };
        let text = format!("TokenPulse · 今日 {cost_str} · {tok_str} tokens");
        *self
            .tray
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(TrayTooltip {
            key,
            text: text.clone(),
        });
        text
    }

    /// Return the browser URL for this server instance.
    #[must_use]
    pub fn url(&self) -> String {
        format!("http://{}", self.address)
    }

    /// Queue an immediate usage scan across all local sources.
    #[must_use]
    pub fn trigger_refresh(&self) -> bool {
        self.cmd_tx
            .as_ref()
            .is_some_and(|tx| tx.send(usage::WorkerCommand::Refresh).is_ok())
    }

    /// Wait for the server to exit. The handle cannot be awaited again once it completes.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the server or its task fails.
    pub async fn wait(&mut self) -> io::Result<()> {
        (&mut self.task).await.map_err(io::Error::other)?
    }

    /// Stop accepting requests and drain open HTTP connections, including SSE.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the server fails or takes longer than five seconds to stop.
    pub async fn stop(mut self) -> io::Result<()> {
        self.shutdown.cancel();
        if let Ok(result) = timeout(Duration::from_secs(5), self.wait()).await {
            return result;
        }

        self.task.abort();
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "timed out waiting for the HTTP server to stop",
        ))
    }
}

impl Drop for LocalServer {
    fn drop(&mut self) {
        self.shutdown.cancel();
        ops::clear_runtime_state(&self.data_dir);
    }
}

#[cfg(test)]
mod tests {
    use std::{io, time::Duration};

    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;
    use tokio::time::timeout;

    use super::LocalServer;

    #[tokio::test]
    async fn stopping_server_ends_an_open_event_stream() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let server = LocalServer::start_with(
            0,
            super::usage::Options {
                data_dir: directory.path().join("data"),
                sources: dm_collect::SOURCES
                    .iter()
                    .map(|source| {
                        (
                            source.tool,
                            dm_collect::Locations::new(directory.path().join(source.tool.id())),
                        )
                    })
                    .collect(),
                legacy_db: None,
                pricing: None,
                include_wsl: false,
                wsl_distros: Vec::new(),
                skip_synced_distros: true,
                scan_interval_sec: 300,
                path_settings: None,
            },
        )
        .await?;
        let address = server.address;
        let mut stream = TcpStream::connect(address).await?;
        let request = format!("GET /api/events HTTP/1.1\r\nHost: {address}\r\n\r\n");
        stream.write_all(request.as_bytes()).await?;

        let mut reader = BufReader::new(stream);
        let mut lines = reader.lines();
        timeout(Duration::from_secs(2), async {
            while let Some(line) = lines.next_line().await? {
                if line == "event: hello" {
                    return Ok(());
                }
            }
            Err(io::Error::other("event stream closed before hello"))
        })
        .await??;
        reader = lines.into_inner();

        server.stop().await?;
        timeout(Duration::from_secs(2), reader.read_to_end(&mut Vec::new())).await??;
        assert!(TcpStream::connect(address).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn write_endpoints_reject_foreign_origin_header() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let server = LocalServer::start_with(
            0,
            super::usage::Options {
                data_dir: directory.path().join("data"),
                sources: dm_collect::SOURCES
                    .iter()
                    .map(|source| {
                        (
                            source.tool,
                            dm_collect::Locations::new(directory.path().join(source.tool.id())),
                        )
                    })
                    .collect(),
                legacy_db: None,
                pricing: None,
                include_wsl: false,
                wsl_distros: Vec::new(),
                skip_synced_distros: true,
                scan_interval_sec: 300,
                path_settings: None,
            },
        )
        .await?;
        let address = server.address;

        // Foreign Origin on POST must be rejected with 403.
        let mut stream = TcpStream::connect(address).await?;
        let bad_req = format!(
            "POST /api/usage/refresh HTTP/1.1\r\nHost: {address}\r\nOrigin: https://evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(bad_req.as_bytes()).await?;
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await?;
        assert!(resp.starts_with("HTTP/1.1 403"), "got: {resp}");

        // Matching loopback Origin must succeed with 200.
        let mut stream = TcpStream::connect(address).await?;
        let ok_req = format!(
            "POST /api/usage/refresh HTTP/1.1\r\nHost: {address}\r\nOrigin: http://{address}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(ok_req.as_bytes()).await?;
        let mut ok_resp = String::new();
        stream.read_to_string(&mut ok_resp).await?;
        assert!(ok_resp.starts_with("HTTP/1.1 200"), "got: {ok_resp}");

        server.stop().await?;
        Ok(())
    }
}
