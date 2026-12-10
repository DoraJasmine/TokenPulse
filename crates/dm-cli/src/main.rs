use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use dm_server::LocalServer;

#[derive(Parser)]
#[command(version, about = "DoraMonitor")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the local web interface
    Web {
        /// Loopback port to use (0 selects an available port)
        #[arg(long, default_value_t = 3847)]
        port: u16,

        /// Print the URL without opening the default browser
        #[arg(long)]
        no_open: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    match Cli::parse().command {
        Command::Web { port, no_open } => web(port, no_open).await,
    }
}

async fn web(port: u16, no_open: bool) -> Result<()> {
    let mut server = LocalServer::start(port)
        .await
        .with_context(|| format!("could not listen on 127.0.0.1:{port}"))?;
    let url = server.url();
    println!("{url}");

    if !no_open {
        tokio::task::spawn_blocking(move || {
            if let Err(error) = open::that_detached(url) {
                eprintln!("could not open the browser: {error}");
            }
        });
    }

    tokio::select! {
        result = server.wait() => result.context("web server stopped"),
        signal = tokio::signal::ctrl_c() => {
            signal.context("could not listen for Ctrl+C")?;
            server.stop().await.context("could not stop the web server")
        }
    }
}
