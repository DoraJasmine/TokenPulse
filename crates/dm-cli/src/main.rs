use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use dm_server::LocalServer;
use dm_server::usage_query::{LocalUsage, UsageQuery};

#[derive(Parser)]
#[command(version, about = "DoraMonitor")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
#[expect(
    clippy::large_enum_variant,
    reason = "one transient parsed command; boxing adds an allocation"
)]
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
    /// Query the local ledger without starting a collector
    Usage {
        #[command(subcommand)]
        query: UsageCommand,
    },
}

#[derive(Subcommand)]
enum UsageCommand {
    /// Print usage totals and dimensions as JSON
    Summary(Filters),
    /// Print request records and a continuation cursor as JSON
    Records {
        #[command(flatten)]
        filters: Filters,
        /// Maximum result rows (1–500)
        #[arg(long)]
        limit: Option<u32>,
        /// Number of rows to skip; use --after for concurrent appends
        #[arg(long, conflicts_with = "after")]
        offset: Option<u32>,
        /// Continue after the previous page's nextCursor
        #[arg(long)]
        after: Option<String>,
    },
}

#[derive(clap::Args)]
struct Filters {
    /// Calendar range: all (default), 24h, today, 7d, 14d, 30d, 90d
    #[arg(long)]
    range: Option<String>,
    /// First local day, inclusive (YYYY-MM-DD)
    #[arg(long)]
    start: Option<String>,
    /// Last local day, inclusive (YYYY-MM-DD)
    #[arg(long)]
    end: Option<String>,
    /// Intersect with a single local day (YYYY-MM-DD)
    #[arg(long)]
    day: Option<String>,
    /// First epoch millisecond, inclusive
    #[arg(long, allow_negative_numbers = true)]
    from: Option<i64>,
    /// Last epoch millisecond, exclusive
    #[arg(long, allow_negative_numbers = true)]
    to: Option<i64>,
    /// Comma-separated tool IDs
    #[arg(long)]
    tool: Option<String>,
    /// Comma-separated workspace keys
    #[arg(long)]
    workspace: Option<String>,
    /// Comma-separated raw or resolved model IDs
    #[arg(long)]
    model: Option<String>,
    /// Comma-separated resolved model IDs
    #[arg(long)]
    resolved: Option<String>,
    /// Comma-separated device IDs (local only)
    #[arg(long)]
    device: Option<String>,
}

impl From<Filters> for UsageQuery {
    fn from(filters: Filters) -> Self {
        let Filters {
            range,
            start,
            end,
            day,
            from,
            to,
            tool,
            workspace,
            model,
            resolved,
            device,
        } = filters;
        Self {
            range,
            start,
            end,
            day,
            from,
            to,
            tool,
            workspace,
            model,
            resolved,
            device,
            ..Self::default()
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    match Cli::parse().command {
        Command::Web { port, no_open } => web(port, no_open).await,
        Command::Usage { query } => usage(query),
    }
}

fn usage(query: UsageCommand) -> Result<()> {
    let local = LocalUsage::open()?;
    let result = match query {
        UsageCommand::Summary(filters) => local.summary(&filters.into()),
        UsageCommand::Records {
            filters,
            limit,
            offset,
            after,
        } => local.records(&UsageQuery {
            limit,
            offset,
            after,
            ..filters.into()
        }),
    }?;
    println!("{result}");
    Ok(())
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
