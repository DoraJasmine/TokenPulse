//! The loopback HTTP server shared by the desktop and CLI.

use std::io;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;

use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

mod routes;
mod usage;
mod usage_paths;

/// A running HTTP server. Dropping the handle initiates shutdown.
pub struct LocalServer {
    address: SocketAddrV4,
    shutdown: CancellationToken,
    task: JoinHandle<io::Result<()>>,
}

impl LocalServer {
    /// Start listening on IPv4 loopback. Port zero requests an available port.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if the socket cannot be bound or its address read.
    pub async fn start(port: u16) -> io::Result<Self> {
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
        let worker =
            worker.map(|worker| tokio::spawn(worker.run(shutdown.clone(), usage.sender())));
        let router = routes::router(address, shutdown.clone(), usage);
        let signal = shutdown.clone();

        let task = tokio::spawn(async move {
            let result = axum::serve(listener, router)
                .with_graceful_shutdown(signal.clone().cancelled_owned())
                .await;
            signal.cancel();
            if let Some(worker) = worker {
                worker.await.map_err(io::Error::other)?;
            }
            result
        });

        Ok(Self {
            address,
            shutdown,
            task,
        })
    }

    /// Return the browser URL for this server instance.
    #[must_use]
    pub fn url(&self) -> String {
        format!("http://{}", self.address)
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
}
