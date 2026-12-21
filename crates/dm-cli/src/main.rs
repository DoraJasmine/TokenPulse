use std::path::PathBuf;
use std::process::{Command as StdCommand, Stdio};
use std::time::Duration;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use dm_server::LocalServer;
use dm_server::ops;
use dm_server::usage_query::{LocalUsage, UsageQuery};

#[derive(Parser)]
#[command(
    name = "tokenpulse",
    version,
    about = "TokenPulse — Local AI coding usage, quota, session & extension monitor"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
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
        #[arg(short = 'p', long, default_value_t = 3847)]
        port: u16,

        /// Print the URL without opening the default browser
        #[arg(long)]
        no_open: bool,

        /// Start in the background, wait for /api/health, and exit
        #[arg(short = 'd', long)]
        background: bool,
    },
    /// Show running daemon health and local ledger status
    Status {
        /// Output style: json (default), plain, or tmux
        #[arg(long, default_value = "json")]
        style: String,
    },
    /// Gracefully stop the running background `TokenPulse` server
    Stop,
    /// Inspect local AI coding tool roots and MCP/Skills capabilities (offline, read-only)
    Tools,
    /// Inspect or trigger multi-device sync on the running server
    Sync {
        #[command(subcommand)]
        action: Option<SyncCommand>,
    },
    /// Inspect, run, or reset the idempotent CC Switch bridge (`dora_bridge`)
    Ccswitch {
        #[command(subcommand)]
        action: CcSwitchCommand,
    },
    /// Query the local ledger without starting a collector
    Usage {
        #[command(subcommand)]
        query: UsageCommand,
    },
    /// Internal installer helper for updating the current user PATH without PowerShell
    #[command(name = "install-path", hide = true)]
    InstallPath {
        /// Action: add or remove
        action: String,
        /// Directory to add or remove from user PATH
        dir: PathBuf,
    },
}

#[derive(Subcommand)]
enum SyncCommand {
    /// Show sync status and cached peers
    Status,
    /// Queue an immediate sync run
    Run,
}

#[derive(Subcommand)]
enum CcSwitchCommand {
    /// Show CC Switch DB, `dora_bridge`, `remote_sync`, and sidecar ledger counts
    Status {
        /// Optional path to cc-switch.db
        #[arg(long)]
        db_path: Option<PathBuf>,
    },
    /// Bridge usage rows idempotently into cc-switch.db
    Sync {
        /// Optional path to cc-switch.db
        #[arg(long)]
        db_path: Option<PathBuf>,
        /// Allow writing even when ccs-ssh-sync (`remote_sync`) rows exist
        #[arg(long)]
        allow_coexist: bool,
        /// Also bridge local machine records in addition to synced peers
        #[arg(long)]
        include_local: bool,
    },
    /// Delete only `dora_bridge` rows from cc-switch.db and clear the sidecar ledger
    Reset {
        /// Optional path to cc-switch.db
        #[arg(long)]
        db_path: Option<PathBuf>,
        /// Required explicit confirmation flag
        #[arg(long)]
        confirm: bool,
    },
    /// Clear only the sidecar bridge ledger without deleting rows from cc-switch.db
    WatermarkReset {
        /// Required explicit confirmation flag
        #[arg(long)]
        confirm: bool,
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

fn main() -> Result<()> {
    let cmd = Cli::parse().command.unwrap_or(Command::Web {
        port: 3847,
        no_open: false,
        background: false,
    });
    let mut runtime = if matches!(cmd, Command::Web { .. }) {
        let mut builder = tokio::runtime::Builder::new_multi_thread();
        builder.worker_threads(2);
        builder
    } else {
        tokio::runtime::Builder::new_current_thread()
    };
    runtime.enable_all().build()?.block_on(run(cmd))
}

async fn run(cmd: Command) -> Result<()> {
    match cmd {
        Command::Web {
            port,
            no_open,
            background,
        } => {
            if background {
                spawn_background(port).await
            } else {
                web(port, no_open).await
            }
        }
        Command::Status { style } => {
            if style.eq_ignore_ascii_case("plain") || style.eq_ignore_ascii_case("tmux") {
                println!("{}", ops::status_line(&style)?);
            } else {
                println!("{}", ops::status_json().await?);
            }
            Ok(())
        }
        Command::Stop => {
            println!("{}", ops::stop_running().await?);
            Ok(())
        }
        Command::Tools => {
            println!("{}", ops::tools_json()?);
            Ok(())
        }
        Command::Sync { action } => {
            let run_now = matches!(action, Some(SyncCommand::Run));
            println!("{}", ops::sync_action(run_now).await?);
            Ok(())
        }
        Command::Ccswitch { action } => {
            let out = match action {
                CcSwitchCommand::Status { db_path } => ops::ccswitch_status(db_path.as_deref())?,
                CcSwitchCommand::Sync {
                    db_path,
                    allow_coexist,
                    include_local,
                } => ops::ccswitch_sync(db_path.as_deref(), allow_coexist, include_local)?,
                CcSwitchCommand::Reset { db_path, confirm } => {
                    ops::ccswitch_reset(db_path.as_deref(), confirm)?
                }
                CcSwitchCommand::WatermarkReset { confirm } => {
                    ops::ccswitch_watermark_reset(confirm)?
                }
            };
            println!("{out}");
            Ok(())
        }
        Command::Usage { query } => usage(query),
        Command::InstallPath { action, dir } => update_user_path(&action, &dir),
    }
}

#[cfg(windows)]
fn update_user_path(action: &str, dir: &std::path::Path) -> Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use winreg::RegValue;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, RegType};

    let target = dir.to_string_lossy().trim_end_matches('\\').to_owned();
    if target.is_empty() {
        anyhow::bail!("empty directory path");
    }

    let hkcu = winreg::RegKey::predef(HKEY_CURRENT_USER);
    let env_key = hkcu
        .open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
        .context("opening HKCU\\Environment")?;

    let (mut parts, reg_type) = match env_key.get_raw_value("Path") {
        Ok(raw) => {
            let text = raw_utf16_to_string(&raw.bytes);
            let list: Vec<String> = text
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            (list, raw.vtype)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            (Vec::new(), RegType::REG_EXPAND_SZ)
        }
        Err(err) => return Err(err).context("reading user Path"),
    };

    let target_lower = target.to_ascii_lowercase();
    let changed = match action {
        "add" => {
            let exists = parts
                .iter()
                .any(|p| p.trim_end_matches('\\').to_ascii_lowercase() == target_lower);
            if exists {
                false
            } else {
                parts.push(target);
                true
            }
        }
        "remove" => {
            let before = parts.len();
            parts.retain(|p| p.trim_end_matches('\\').to_ascii_lowercase() != target_lower);
            parts.len() != before
        }
        other => anyhow::bail!("unknown install-path action: {other}"),
    };

    if !changed {
        return Ok(());
    }

    let next_type = match reg_type {
        RegType::REG_SZ => RegType::REG_SZ,
        _ => RegType::REG_EXPAND_SZ,
    };

    if parts.is_empty() && action == "remove" {
        let _ = env_key.delete_value("Path");
    } else {
        let joined = parts.join(";");
        let mut wide: Vec<u16> = OsStr::new(&joined).encode_wide().collect();
        wide.push(0);
        let bytes: Vec<u8> = wide.into_iter().flat_map(u16::to_le_bytes).collect();
        env_key
            .set_raw_value(
                "Path",
                &RegValue {
                    bytes: bytes.into(),
                    vtype: next_type,
                },
            )
            .context("writing user Path")?;
    }

    broadcast_env_change();
    Ok(())
}

#[cfg(windows)]
fn raw_utf16_to_string(bytes: &[u8]) -> String {
    let mut units = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let unit = u16::from_le_bytes([pair[0], pair[1]]);
        if unit == 0 {
            break;
        }
        units.push(unit);
    }
    String::from_utf16_lossy(&units)
}

#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "broadcasts WM_SETTINGCHANGE via Win32 SendMessageTimeoutW after updating HKCU\\Environment\\Path"
)]
fn broadcast_env_change() {
    use windows_sys::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
    };

    let param: Vec<u16> = "Environment\0".encode_utf16().collect();
    let mut result: usize = 0;
    // SAFETY: Broadcasts WM_SETTINGCHANGE with a valid NUL-terminated UTF-16 string
    // and bounded timeout; no pointers escape after SendMessageTimeoutW returns.
    unsafe {
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST as HWND,
            WM_SETTINGCHANGE,
            0 as WPARAM,
            param.as_ptr() as LPARAM,
            SMTO_ABORTIFHUNG,
            2_000,
            &raw mut result,
        );
    }
}

#[cfg(not(windows))]
fn update_user_path(_action: &str, _dir: &std::path::Path) -> Result<()> {
    anyhow::bail!("install-path is only supported on Windows")
}

async fn spawn_background(port: u16) -> Result<()> {
    let exe = std::env::current_exe().context("locating current tokenpulse binary")?;
    let mut cmd = StdCommand::new(exe);
    cmd.args(["web", "--port", &port.to_string(), "--no-open"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    let child = cmd
        .spawn()
        .context("spawning background TokenPulse server")?;
    let child_pid = child.id();
    let dir = ops::data_dir()?;
    for _ in 0..35 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Some(st) = ops::read_runtime_state(&dir) {
            if st.pid == child_pid && ops::probe_health(&st.url).await.is_some() {
                println!("{}", ops::format_runtime_state(&st)?);
                return Ok(());
            }
        }
    }
    anyhow::bail!("background server (pid {child_pid}) did not become healthy within timeout")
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
