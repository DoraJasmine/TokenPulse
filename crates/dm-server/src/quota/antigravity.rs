mod acp;
mod identity;

use identity::Context;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;

use super::identity::{AccountIdentity, Provider};
use super::probe::{
    MetadataPatch, Origin, ProbeFailure, ProbeOutcome, QuotaPayload, UnavailableReason, ValidProbe,
};
use super::{ProviderQuota, QuotaWindow, parse_epoch_iso, pick_f64, write_cached_provider};

const SERVICE: &str = "exa.language_server_pb.LanguageServerService";
const AGY_CLI_COOLDOWN: Duration = Duration::from_secs(15 * 60);
const AGY_CLI_FORCE_COOLDOWN: Duration = Duration::from_secs(60);
const AGY_CLI_FRESH_TTL_SECS: i64 = 20 * 60;
const AGY_CLI_TIMEOUT: Duration = Duration::from_secs(18);
const AGY_CLI_ACCOUNT_KEY: &str = "antigravity:cli";
pub(crate) const AGY_CLI_CACHE_FILE: &str = "antigravity-cli-quota.json";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HubFile {
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    http_port: u16,
    #[serde(default)]
    https_port: u16,
    #[serde(default)]
    subclient_type: String,
    csrf_token: String,
}

struct HubCandidate {
    http_port: u16,
    https_port: u16,
    csrf_token: String,
    is_cli: bool,
    modified: SystemTime,
}

#[derive(Debug, Clone)]
struct HubProbeResult {
    windows: Vec<QuotaWindow>,
    plan: Option<String>,
    account_key: String,
    is_cli: bool,
    fetched_at: DateTime<Utc>,
    lane_id: String,
}

#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Check whether a local Antigravity hub PID is alive via Win32 OpenProcess/GetExitCodeProcess"
)]
fn is_pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, GetLastError};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const STILL_ACTIVE: u32 = 259;

    if pid == 0 {
        return false;
    }
    // SAFETY: OpenProcess takes a numeric PID. We query only a valid handle and close it once.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &raw mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    if Path::new("/proc").is_dir() {
        return PathBuf::from(format!("/proc/{pid}")).exists();
    }
    std::process::Command::new("ps")
        .arg("-p")
        .arg(pid.to_string())
        .output()
        .is_ok_and(|out| out.status.success())
}

#[cfg(not(any(windows, unix)))]
fn is_pid_alive(pid: u32) -> bool {
    pid > 0
}

fn push_daemon_folders(folders: &mut BTreeSet<PathBuf>, root: &Path) {
    // A WSL hub record may point to an unrelated port on this host.
    if root.to_string_lossy().starts_with(r"\\") {
        return;
    }
    folders.insert(root.join("daemon"));
    folders.insert(root.join("antigravity").join("daemon"));
    folders.insert(root.join("antigravity-cli").join("daemon"));
    if let Some(parent) = root.parent() {
        if root
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("conversations"))
        {
            folders.insert(parent.join("daemon"));
        }
    }
}

pub(super) fn running_in_wsl() -> bool {
    static WSL: OnceLock<bool> = OnceLock::new();
    *WSL.get_or_init(|| {
        cfg!(target_os = "linux")
            && (std::env::var_os("WSL_DISTRO_NAME").is_some()
                || fs::read_to_string("/proc/sys/kernel/osrelease")
                    .is_ok_and(|v| v.to_ascii_lowercase().contains("microsoft")))
    })
}

// A host-backed language server uses the desktop IDE login. Its PID and port
// really are local to WSL, so a process liveness check cannot distinguish it.
fn host_language_server(wsl: bool, name: &str, is_cli: bool, has_host: bool) -> bool {
    wsl && !is_cli && name.starts_with("ls_") && has_host
}

pub(crate) fn trusted_cache(source: Option<&str>) -> bool {
    // Older WSL snapshots do not distinguish a forwarded IDE.
    trusted_source(source, running_in_wsl())
}

fn trusted_source(source: Option<&str>, wsl: bool) -> bool {
    !wsl || matches!(source, Some("cli-hub-rpc" | "wsl-ide-hub-rpc" | "agy-cli"))
}

// The usage command may not report the signed-in email. A device-scoped
// pseudonym prevents unrelated CLI logins from sharing estimator samples.
fn cli_key(data_dir: &Path) -> String {
    let id = crate::sync::device_id(data_dir)
        .unwrap_or_else(|_| data_dir.to_string_lossy().into_owned());
    let hash = hex::encode(Sha256::digest(format!("agy-cli:{id}")));
    format!("{AGY_CLI_ACCOUNT_KEY}:{hash:.16}")
}

fn daemon_folders(roots: &[PathBuf]) -> BTreeSet<PathBuf> {
    let mut folders = BTreeSet::new();
    for root in roots {
        push_daemon_folders(&mut folders, root);
    }
    for env_key in [
        "ANTIGRAVITY_HOME",
        "ANTIGRAVITY_CLI_HOME",
        "GEMINI_CLI_HOME",
    ] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                push_daemon_folders(&mut folders, Path::new(trimmed));
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        let gemini = home.join(".gemini");
        push_daemon_folders(&mut folders, &gemini);
    }

    folders
}

fn hubs(folders: BTreeSet<PathBuf>) -> Vec<HubCandidate> {
    let mut result = Vec::new();
    let wsl = running_in_wsl();
    for folder in folders {
        let is_cli = folder.components().any(|c| {
            c.as_os_str()
                .to_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("antigravity-cli"))
        });
        let Ok(files) = fs::read_dir(&folder) else {
            continue;
        };
        for entry in files.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let file_pid = if let Some(pid_str) = name_str
                .strip_prefix("hub_")
                .and_then(|n| n.strip_suffix(".json"))
            {
                let Ok(parsed) = pid_str.parse::<u32>() else {
                    continue;
                };
                parsed
            } else if (name_str.starts_with("ls_") || name_str.starts_with("cli_"))
                && Path::new(name_str)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            {
                0
            } else {
                continue;
            };
            let is_cli_file = is_cli || name_str.starts_with("cli_");
            if host_language_server(
                wsl,
                name_str,
                is_cli_file,
                wsl && folder.join(format!("{name_str}.host")).is_file(),
            ) {
                continue;
            }
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let Some(hub) = fs::read(entry.path())
                .ok()
                .and_then(|bytes| serde_json::from_slice::<HubFile>(&bytes).ok())
            else {
                continue;
            };
            if hub.csrf_token.trim().is_empty() || (hub.http_port == 0 && hub.https_port == 0) {
                continue;
            }
            let pid = if hub.pid > 0 { hub.pid } else { file_pid };
            if pid == 0 || !is_pid_alive(pid) {
                continue;
            }
            let is_cli = is_cli_file || hub.subclient_type.eq_ignore_ascii_case("cli");
            result.push(HubCandidate {
                http_port: hub.http_port,
                https_port: hub.https_port,
                csrf_token: hub.csrf_token,
                is_cli,
                modified,
            });
        }
    }

    // Closed ports from dead PIDs can stall a Windows connection for seconds.
    result.sort_by_key(|hub| (hub.is_cli, std::cmp::Reverse(hub.modified)));
    result.truncate(10);
    result
}

async fn local_call(
    client: &reqwest::Client,
    address: &str,
    token: &str,
    method: &str,
) -> reqwest::Result<Value> {
    client
        .post(format!("{address}/{SERVICE}/{method}"))
        .header("x-codeium-csrf-token", token)
        .header("Connect-Protocol-Version", "1")
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CliError {
    NoIdentity,
    NotSignedIn,
    NotInstalled,
    Timeout,
    Unavailable,
}

impl CliError {
    fn reason(self) -> &'static str {
        match self {
            Self::NoIdentity => "hub_not_running",
            Self::NotSignedIn => "not_signed_in",
            Self::NotInstalled => "cli_not_installed",
            Self::Timeout => "timeout",
            Self::Unavailable => "agy_cli_unavailable",
        }
    }
}

type CliGate = AsyncMutex<BTreeMap<String, (Instant, CliError)>>;
fn agy_cli_gate() -> &'static CliGate {
    static GATE: OnceLock<CliGate> = OnceLock::new();
    GATE.get_or_init(|| AsyncMutex::new(BTreeMap::new()))
}

fn default_unavailable_quota(reason: &str, source: &str, account_key: &str) -> ProviderQuota {
    ProviderQuota {
        provider: "antigravity".to_owned(),
        tool: "antigravity".to_owned(),
        label: "Antigravity".to_owned(),
        available: false,
        reason: Some(reason.to_owned()),
        source: Some(source.to_owned()),
        plan_type: None,
        credits_balance: None,
        reset_credits: None,
        account_key: account_key.to_owned(),
        fetched_at: None,
        windows: Vec::new(),
        device: "local".to_owned(),
        device_label: "本机".to_owned(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    }
}

fn hub_origin(hub: &HubCandidate) -> Origin {
    Origin {
        device: "local".to_owned(),
        lane: super::probe::LaneId {
            provider: Provider::ANTIGRAVITY,
            id: format!(
                "{}:{}:{}",
                if hub.is_cli { "cli-hub" } else { "ide-hub" },
                hub.http_port,
                hub.https_port
            ),
        },
    }
}

fn credentials_rejected(error: &reqwest::Error) -> bool {
    error.status().is_some_and(|status| {
        matches!(
            status,
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
        )
    })
}

async fn retry_get_user_status(
    client: &reqwest::Client,
    address: &str,
    token: &str,
    origin: Origin,
) -> Result<Value, ProbeFailure> {
    tokio::time::sleep(Duration::from_millis(150)).await;
    local_call(client, address, token, "GetUserStatus")
        .await
        .map_err(|error| ProbeFailure {
            origin,
            reason: if credentials_rejected(&error) {
                UnavailableReason::CredentialsRejected
            } else {
                UnavailableReason::IdentityUnavailable
            },
        })
}

async fn probe_single_hub(client: &reqwest::Client, hub: &HubCandidate) -> ProbeOutcome {
    let mut last_reason = UnavailableReason::HubNotRunning;
    for (scheme, port) in [("http", hub.http_port), ("https", hub.https_port)] {
        if port == 0 {
            continue;
        }
        let address = format!("{scheme}://127.0.0.1:{port}");
        let (summary, status) = tokio::join!(
            local_call(
                client,
                &address,
                &hub.csrf_token,
                "RetrieveUserQuotaSummary"
            ),
            local_call(client, &address, &hub.csrf_token, "GetUserStatus"),
        );
        let summary = match summary {
            Ok(summary) => summary,
            Err(error) => {
                if credentials_rejected(&error) {
                    last_reason = UnavailableReason::CredentialsRejected;
                } else if error.is_timeout() {
                    last_reason = UnavailableReason::Timeout;
                } else {
                    last_reason = UnavailableReason::QuotaUnavailable;
                }
                continue;
            }
        };
        let status = if let Ok(status) = status {
            status
        } else {
            // Quota succeeded, so only retry identity. Never reclassify the
            // already returned windows as an anonymous valid snapshot.
            match retry_get_user_status(client, &address, &hub.csrf_token, hub_origin(hub)).await {
                Ok(status) => status,
                Err(failure) => return ProbeOutcome::Unavailable(failure),
            }
        };
        let Some(account_key) = status
            .pointer("/userStatus/email")
            .and_then(Value::as_str)
            .and_then(identity::account_key)
        else {
            return ProbeOutcome::Unavailable(ProbeFailure {
                origin: hub_origin(hub),
                reason: UnavailableReason::IdentityUnavailable,
            });
        };
        let Ok(identity) = AccountIdentity::decode("antigravity", &account_key) else {
            return ProbeOutcome::Unavailable(ProbeFailure {
                origin: hub_origin(hub),
                reason: UnavailableReason::IdentityUnavailable,
            });
        };
        let windows = parse_windows(&summary);
        if windows.is_empty() {
            last_reason = UnavailableReason::InvalidResponse;
            continue;
        }
        return ProbeOutcome::Valid(ValidProbe {
            origin: hub_origin(hub),
            identity,
            quota: Some(QuotaPayload {
                windows,
                fetched_at: Utc::now(),
            }),
            metadata: MetadataPatch {
                plan_type: extract_antigravity_plan(&status),
            },
        });
    }
    ProbeOutcome::Unavailable(ProbeFailure {
        origin: hub_origin(hub),
        reason: last_reason,
    })
}

/// Deduplicate probed hubs by account identity.
///
/// - If IDE and `agy` CLI hubs share the same email hash, keep only the IDE hub.
/// - If IDE and `agy` CLI hubs are logged into different accounts, return both independently.
fn dedup_hub_probes(probes: Vec<HubProbeResult>) -> Vec<HubProbeResult> {
    let mut by_key: BTreeMap<String, HubProbeResult> = BTreeMap::new();
    for probe in probes {
        let key = probe.account_key.clone();
        if let Some(existing) = by_key.get_mut(&key) {
            if existing.is_cli && !probe.is_cli {
                let plan = probe.plan.or_else(|| existing.plan.take());
                *existing = HubProbeResult { plan, ..probe };
            } else if existing.plan.is_none() {
                existing.plan = probe.plan;
            }
        } else {
            by_key.insert(key, probe);
        }
    }
    let mut out: Vec<HubProbeResult> = by_key.into_values().collect();
    out.sort_by(|a, b| {
        a.is_cli
            .cmp(&b.is_cli)
            .then_with(|| a.account_key.cmp(&b.account_key))
    });
    out
}

fn build_provider_from_probe(
    probe: HubProbeResult,
    ide_index: usize,
    cli_index: usize,
) -> (ProviderQuota, String) {
    let account_key = probe.account_key;
    let suffix: String = account_key
        .strip_prefix("antigravity:")
        .unwrap_or("default")
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(24)
        .collect();
    let (label, source, cache_file) = if probe.is_cli {
        let label = if cli_index == 0 {
            "Antigravity CLI".to_owned()
        } else {
            format!("Antigravity CLI · 账号 {}", cli_index + 1)
        };
        (
            label,
            "cli-hub-rpc",
            format!("antigravity-quota-cli-{suffix}.json"),
        )
    } else if ide_index == 0 {
        (
            "Antigravity".to_owned(),
            "hub-rpc",
            "antigravity-quota.json".to_owned(),
        )
    } else {
        (
            format!("Antigravity · 账号 {}", ide_index + 1),
            "hub-rpc",
            format!("antigravity-quota-{suffix}.json"),
        )
    };
    let source = if !probe.is_cli && running_in_wsl() {
        "wsl-ide-hub-rpc"
    } else {
        source
    };
    let quota = ProviderQuota {
        provider: "antigravity".to_owned(),
        tool: "antigravity".to_owned(),
        label,
        available: true,
        reason: None,
        source: Some(source.to_owned()),
        plan_type: probe.plan,
        credits_balance: None,
        reset_credits: None,
        account_key,
        fetched_at: Some(probe.fetched_at.to_rfc3339()),
        windows: probe.windows,
        device: "local".to_owned(),
        device_label: "本机".to_owned(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    };
    (quota, cache_file)
}

#[derive(Serialize, Deserialize)]
struct CliSnapshot {
    #[serde(flatten)]
    quota: ProviderQuota,
    #[serde(rename = "probeFingerprint")]
    fingerprint: String,
}

pub(crate) fn cached_cli_for_account(
    data: &Path,
    roots: &[PathBuf],
    account_key: &str,
) -> Option<ProviderQuota> {
    Context::candidates(data, roots)
        .into_iter()
        .filter(|ctx| ctx.account == account_key)
        .find_map(|ctx| read_recent_agy_cli_cache(data, &ctx))
}

fn cli_snapshot_setting_key(fingerprint: &str) -> String {
    format!("agy-cli-snapshot:{fingerprint}")
}

fn read_recent_agy_cli_cache(data: &Path, ctx: &Context) -> Option<ProviderQuota> {
    let key = cli_snapshot_setting_key(&ctx.fingerprint);
    let text = super::store::get_setting(data, &key)
        .or_else(|| super::store::get_setting(data, "agy-cli-snapshot"))?;
    let snapshot: CliSnapshot = serde_json::from_str(&text).ok()?;
    let mut quota = snapshot.quota;
    if !ctx.can_read_usage
        || snapshot.fingerprint != ctx.fingerprint
        || quota.account_key != ctx.account
        || quota.source.as_deref() != Some("agy-cli")
        || quota.provider != "antigravity"
        || !quota.available
        || quota.windows.is_empty()
    {
        return None;
    }
    quota.plan_type = acp::cached(data, ctx).or(quota.plan_type);
    let is_fresh = quota
        .fetched_at
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|dt| {
            Utc::now()
                .signed_duration_since(dt.with_timezone(&Utc))
                .num_seconds()
                < AGY_CLI_FRESH_TTL_SECS
        });
    quota.reason = if is_fresh {
        None
    } else {
        Some("stale".to_owned())
    };
    Some(quota)
}

fn agy_binary_candidates() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        vec![
            PathBuf::from("agy.exe"),
            PathBuf::from("agy.cmd"),
            PathBuf::from("agy"),
        ]
    }
    #[cfg(not(windows))]
    {
        let mut out = vec![PathBuf::from("agy")];
        if let Some(home) = dirs::home_dir() {
            let local_bin = home.join(".local").join("bin").join("agy");
            if local_bin.is_file() {
                out.push(local_bin);
            }
        }
        let usr_local = PathBuf::from("/usr/local/bin/agy");
        if usr_local.is_file() {
            out.push(usr_local);
        }
        out
    }
}

async fn run_agy_usage_command(ctx: &Context) -> Result<Vec<QuotaWindow>, CliError> {
    for bin in agy_binary_candidates() {
        let mut cmd = acp::command(&bin, ctx);
        cmd.args(["usage", "--json"]);
        match tokio::time::timeout(AGY_CLI_TIMEOUT, cmd.output()).await {
            Err(_) => return Err(CliError::Timeout),
            Ok(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => {}
            Ok(Ok(out)) if out.status.success() => {
                return parse_agy_cli_usage_json(&String::from_utf8_lossy(&out.stdout));
            }
            Ok(_) => return Err(CliError::Unavailable),
        }
    }
    Err(CliError::NotInstalled)
}

fn parse_agy_cli_usage_json(stdout: &str) -> Result<Vec<QuotaWindow>, CliError> {
    let trimmed = stdout.trim();
    let json_slice = trimmed
        .find('{')
        .and_then(|idx| trimmed.get(idx..))
        .unwrap_or(trimmed);
    let root: Value = serde_json::from_str(json_slice).map_err(|_| CliError::Unavailable)?;
    if let Some(status) = root.get("status").and_then(Value::as_str) {
        if status.eq_ignore_ascii_case("not_signed_in") {
            return Err(CliError::NotSignedIn);
        }
        if !status.eq_ignore_ascii_case("SUCCESS") {
            return Err(CliError::Unavailable);
        }
    }
    let windows = parse_windows(&root);
    if windows.is_empty() {
        return Err(CliError::Unavailable);
    }
    Ok(windows)
}

fn is_snapshot_stale(quota: &ProviderQuota) -> bool {
    quota
        .fetched_at
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .is_none_or(|dt| {
            Utc::now()
                .signed_duration_since(dt.with_timezone(&Utc))
                .num_seconds()
                >= AGY_CLI_FRESH_TTL_SECS
        })
}

fn sandbox_label_for_account(
    contexts: &[Context],
    account_key: &str,
    kettu_labels: &BTreeMap<String, String>,
) -> Option<String> {
    let mut slug: Option<String> = None;
    for ctx in contexts {
        if ctx.account != account_key {
            continue;
        }
        match ctx.sandbox_slug() {
            None => return None,
            Some(found) if slug.is_none() => slug = Some(found),
            Some(_) => {}
        }
    }
    let slug = slug?;
    let tool_key = dm_core::format_tool_key(dm_core::Tool::Antigravity, Some(&slug));
    let display = crate::usage_paths::display_tool_label(&tool_key, kettu_labels);
    if display.starts_with("Antigravity") {
        Some(display)
    } else {
        Some(format!("Antigravity · {display}"))
    }
}

fn apply_sandbox_labels(
    providers: &mut [ProviderQuota],
    contexts: &[Context],
    kettu_labels: &BTreeMap<String, String>,
) {
    for quota in providers {
        if quota.provider != "antigravity" || quota.device != "local" {
            continue;
        }
        if let Some(label) = sandbox_label_for_account(contexts, &quota.account_key, kettu_labels) {
            quota.label = label;
        }
    }
}

pub(super) fn resolve_contexts(data_dir: &Path, roots: &[PathBuf]) -> Vec<Context> {
    Context::candidates(data_dir, roots)
}

pub(super) fn enrich_sandbox_labels_with_contexts(
    providers: &mut [ProviderQuota],
    contexts: &[Context],
    kettu_labels: &BTreeMap<String, String>,
) {
    apply_sandbox_labels(providers, contexts, kettu_labels);
}

pub(super) fn enrich_sandbox_labels(
    providers: &mut [ProviderQuota],
    data_dir: &Path,
    roots: &[PathBuf],
    kettu_labels: &BTreeMap<String, String>,
) {
    let contexts = resolve_contexts(data_dir, roots);
    apply_sandbox_labels(providers, &contexts, kettu_labels);
}

pub(super) fn sandbox_account_bindings_from_contexts(
    contexts: &[Context],
) -> BTreeMap<(String, String, String), String> {
    let mut bindings = BTreeMap::new();
    for ctx in contexts {
        if !ctx.can_read_usage {
            continue;
        }
        let slug = ctx.sandbox_slug();
        let tool_key = dm_core::format_tool_key(dm_core::Tool::Antigravity, slug.as_deref());
        bindings
            .entry(("本机".to_owned(), tool_key, "antigravity".to_owned()))
            .or_insert_with(|| ctx.account.clone());
    }
    bindings
}

fn sandbox_lane_id(ctx: &Context) -> String {
    match ctx.sandbox_slug() {
        Some(slug) => format!("kettu-sandbox:{slug}"),
        None => format!("cli-context:{}", ctx.account),
    }
}

async fn fetch_via_agy_cli(
    data_dir: &Path,
    roots: &[PathBuf],
    force: bool,
) -> Result<Vec<ProviderQuota>, CliError> {
    let mut seen_accounts = BTreeSet::new();
    let contexts: Vec<Context> = Context::candidates(data_dir, roots)
        .into_iter()
        .filter(|c| c.can_read_usage && seen_accounts.insert(c.account.clone()))
        .collect();
    let multi_context = contexts.len() > 1;
    fetch_via_agy_cli_for_contexts(data_dir, &contexts, force, multi_context).await
}

async fn fetch_via_agy_cli_for_contexts(
    data_dir: &Path,
    contexts: &[Context],
    force: bool,
    multi_context: bool,
) -> Result<Vec<ProviderQuota>, CliError> {
    if contexts.is_empty() {
        return Err(CliError::NoIdentity);
    }
    let min_interval = if force {
        AGY_CLI_FORCE_COOLDOWN
    } else {
        AGY_CLI_COOLDOWN
    };
    let mut cards = Vec::with_capacity(contexts.len());
    let mut last_err = CliError::Unavailable;
    for ctx in contexts {
        let cooled = {
            let gate = agy_cli_gate().lock().await;
            gate.get(&ctx.fingerprint)
                .filter(|(last, _)| last.elapsed() < min_interval)
                .map(|(_, err)| *err)
        };
        if let Some(error) = cooled {
            if let Some(mut cached) = read_recent_agy_cli_cache(data_dir, ctx) {
                cached.reason = Some("stale".into());
                cards.push(cached);
            } else {
                last_err = error;
            }
            continue;
        }
        // Release the cooldown lock before spawning the external CLI so one slow
        // context never blocks cooldown checks or probes for other contexts.
        let result = probe_agy_cli(data_dir, ctx, force, multi_context).await;
        let reason = result
            .as_ref()
            .err()
            .copied()
            .unwrap_or(CliError::Unavailable);
        {
            let mut gate = agy_cli_gate().lock().await;
            gate.insert(ctx.fingerprint.clone(), (Instant::now(), reason));
        }
        match result {
            Ok(mut card) => {
                if !cards.is_empty() && card.label == "Antigravity (agy CLI)" {
                    card.label = format!("Antigravity (agy CLI) · 账号 {}", cards.len() + 1);
                }
                cards.push(card);
            }
            Err(err) => last_err = err,
        }
    }
    if cards.is_empty() {
        Err(last_err)
    } else {
        Ok(cards)
    }
}

async fn probe_agy_cli(
    data_dir: &Path,
    ctx: &Context,
    force: bool,
    multi_context: bool,
) -> Result<ProviderQuota, CliError> {
    let result = run_agy_usage_command(ctx).await;
    if Context::for_home(&ctx.home, data_dir) != *ctx {
        return Err(CliError::Unavailable);
    }
    let previous = read_recent_agy_cli_cache(data_dir, ctx);
    let mut quota = match result {
        Err(error) => {
            let mut stale = previous.ok_or(error)?;
            stale.reason = Some("stale".into());
            stale
        }
        Ok(windows) => ProviderQuota {
            provider: "antigravity".to_owned(),
            tool: "antigravity".to_owned(),
            label: "Antigravity (agy CLI)".to_owned(),
            available: true,
            reason: None,
            source: Some("agy-cli".to_owned()),
            plan_type: previous.and_then(|q| q.plan_type),
            credits_balance: None,
            reset_credits: None,
            account_key: ctx.account.clone(),
            fetched_at: Some(Utc::now().to_rfc3339()),
            windows,
            device: "local".to_owned(),
            device_label: "本机".to_owned(),
            balances: None,
            account_state: None,
            transport_source: None,
            freshness: None,
            last_error: None,
        },
    };
    quota.plan_type = acp::membership(data_dir, ctx, force)
        .await?
        .or(quota.plan_type);
    if Context::for_home(&ctx.home, data_dir) != *ctx {
        return Err(CliError::Unavailable);
    }
    if quota.reason.is_none() {
        let snapshot = serde_json::to_string(&CliSnapshot {
            quota: quota.clone(),
            fingerprint: ctx.fingerprint.clone(),
        })
        .map_err(|_| CliError::Unavailable)?;
        let key = cli_snapshot_setting_key(&ctx.fingerprint);
        super::store::set_setting(data_dir, &key, &snapshot).map_err(|_| CliError::Unavailable)?;
        if multi_context {
            let lane_id = format!("agy-cli:{}", quota.account_key);
            super::write_cached_provider_with_lane(data_dir, &quota, &lane_id);
        } else {
            super::write_cached_provider(data_dir, &quota);
        }
        super::archive_verified_provider(data_dir, &quota);
    }
    Ok(quota)
}

pub(super) async fn fetch_all(
    data_dir: &Path,
    roots: Vec<PathBuf>,
    enable_agy_cli: bool,
    force: bool,
) -> Vec<ProviderQuota> {
    let (hubs, cached, all_contexts, kettu_labels) = tokio::task::spawn_blocking({
        let data = data_dir.to_owned();
        let scan_roots = roots.clone();
        move || {
            (
                hubs(daemon_folders(&scan_roots)),
                read_all_antigravity_caches(&data),
                Context::candidates(&data, &scan_roots),
                crate::usage_paths::kettu_agent_labels(),
            )
        }
    })
    .await
    .unwrap_or_default();
    fetch_from_hubs_with_context(
        data_dir,
        &hubs,
        cached,
        enable_agy_cli,
        force,
        &roots,
        &all_contexts,
        &kettu_labels,
    )
    .await
}

pub(crate) fn hub_cache_paths(data: &Path) -> Vec<PathBuf> {
    let mut paths = vec![data.join("antigravity-quota.json")];
    if let Ok(entries) = fs::read_dir(data) {
        let mut extra: Vec<_> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("antigravity-quota-"))
                    && path
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            })
            .collect();
        extra.sort();
        paths.extend(extra);
    }
    paths
}

pub(super) fn read_all_antigravity_caches(data: &Path) -> Vec<ProviderQuota> {
    super::store::providers(data)
        .into_iter()
        .filter(|quota| {
            quota.provider == "antigravity"
                && quota.available
                && !quota.windows.is_empty()
                && trusted_cache(quota.source.as_deref())
        })
        .map(|mut quota| {
            if quota.reason.is_none() {
                quota.reason = Some("stale".into());
            }
            quota
        })
        .collect()
}

fn cache_probes(
    data: &Path,
    probes: Vec<HubProbeResult>,
    cached: &[ProviderQuota],
) -> Vec<ProviderQuota> {
    let mut ide_index = 0;
    let mut cli_index = 0;
    let mut out = Vec::with_capacity(probes.len());
    for mut probe in probes {
        let mut plan = cached
            .iter()
            .find(|q| q.account_key == probe.account_key)
            .and_then(|q| q.plan_type.clone());
        MetadataPatch {
            plan_type: probe.plan.take(),
        }
        .merge_plan(&mut plan);
        probe.plan = plan;
        let is_cli = probe.is_cli;
        let lane_id = probe.lane_id.clone();
        let (quota, cache_file) = build_provider_from_probe(probe, ide_index, cli_index);
        if is_cli {
            cli_index += 1;
        } else {
            ide_index += 1;
        }
        // The primary is read first. A partial probe can promote another IDE
        // account, so preserve the displaced snapshot under its verified hash.
        if cache_file == "antigravity-quota.json"
            && let Some(old) = cached.first()
            && old.account_key != quota.account_key
            && matches!(old.source.as_deref(), Some("hub-rpc" | "wsl-ide-hub-rpc"))
            && identity::account_hash(&old.account_key).is_some()
        {
            write_cached_provider(data, old);
            super::archive_verified_provider(data, old);
        }
        super::write_cached_provider_with_lane(data, &quota, &lane_id);
        super::archive_verified_provider(data, &quota);
        out.push(quota);
    }
    out
}

fn append_stale_missing_accounts(providers: &mut Vec<ProviderQuota>, cached: Vec<ProviderQuota>) {
    for mut quota in cached {
        if !providers
            .iter()
            .any(|provider| provider.account_key == quota.account_key)
        {
            quota.reason = Some("stale".into());
            providers.push(quota);
        }
    }
}

#[cfg(test)]
async fn fetch_from_hubs(
    data_dir: &Path,
    hubs: &[HubCandidate],
    cached: Vec<ProviderQuota>,
    enable_agy_cli: bool,
    force: bool,
    roots: &[PathBuf],
) -> Vec<ProviderQuota> {
    let all_contexts = Context::candidates(data_dir, roots);
    let kettu_labels = crate::usage_paths::kettu_agent_labels();
    fetch_from_hubs_with_context(
        data_dir,
        hubs,
        cached,
        enable_agy_cli,
        force,
        roots,
        &all_contexts,
        &kettu_labels,
    )
    .await
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn fetch_from_hubs_with_context(
    data_dir: &Path,
    hubs: &[HubCandidate],
    mut cached: Vec<ProviderQuota>,
    enable_agy_cli: bool,
    force: bool,
    roots: &[PathBuf],
    all_contexts: &[Context],
    kettu_labels: &BTreeMap<String, String>,
) -> Vec<ProviderQuota> {
    if hubs.is_empty() && !cached.is_empty() {
        if enable_agy_cli {
            let explicit_homes: BTreeSet<PathBuf> = roots
                .iter()
                .filter_map(|root| Context::home_from_root(root))
                .collect();
            let mut seen_cli = BTreeSet::new();
            let needs_cli: Vec<Context> = all_contexts
                .iter()
                .filter(|ctx| ctx.can_read_usage && seen_cli.insert(ctx.account.clone()))
                .filter(|ctx| {
                    force
                        || (explicit_homes.contains(&ctx.home)
                            && !cached.iter().any(|q| q.account_key == ctx.account))
                        || cached
                            .iter()
                            .find(|q| q.account_key == ctx.account)
                            .is_some_and(is_snapshot_stale)
                })
                .cloned()
                .collect();
            if !needs_cli.is_empty()
                && let Ok(fresh_cards) = fetch_via_agy_cli_for_contexts(
                    data_dir,
                    &needs_cli,
                    force,
                    all_contexts.len() > 1,
                )
                .await
            {
                let refreshed: BTreeSet<String> = fresh_cards
                    .iter()
                    .map(|card| card.account_key.clone())
                    .collect();
                for card in fresh_cards {
                    if let Some(existing) = cached
                        .iter_mut()
                        .find(|q| q.account_key == card.account_key)
                    {
                        *existing = card;
                    } else {
                        cached.push(card);
                    }
                }
                for q in &mut cached {
                    if !refreshed.contains(&q.account_key) {
                        q.reason = Some("cached_hub_not_running".into());
                    }
                }
                apply_sandbox_labels(&mut cached, all_contexts, kettu_labels);
                return cached;
            }
        }
        for q in &mut cached {
            q.reason = Some("cached_hub_not_running".into());
        }
        apply_sandbox_labels(&mut cached, all_contexts, kettu_labels);
        return cached;
    }
    let mut timed_out = false;
    let mut probe_errors = false;
    let mut identity_unavailable = false;
    let mut probed = Vec::new();
    if !hubs.is_empty() {
        // The hub uses a local self-signed certificate. Never use this client for external URLs.
        if let Ok(client) = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_millis(800))
            .timeout(Duration::from_secs(3))
            .build()
        {
            let result = tokio::time::timeout(Duration::from_secs(8), async {
                let mut seen_ports = BTreeSet::new();
                for hub in hubs {
                    if !seen_ports.insert((hub.http_port, hub.https_port)) {
                        continue;
                    }
                    match probe_single_hub(&client, hub).await {
                        ProbeOutcome::Valid(valid) => {
                            debug_assert_eq!(valid.origin.device, "local");
                            debug_assert_eq!(valid.origin.lane.provider, Provider::ANTIGRAVITY);
                            let is_cli = valid.origin.lane.id.starts_with("cli-hub");
                            let lane_id = valid.origin.lane.id.clone();
                            if let Some(quota) = valid.quota {
                                probed.push(HubProbeResult {
                                    windows: quota.windows,
                                    plan: valid.metadata.plan_type,
                                    account_key: valid.identity.to_wire(),
                                    is_cli,
                                    fetched_at: quota.fetched_at,
                                    lane_id,
                                });
                            } else {
                                probe_errors = true;
                            }
                        }
                        ProbeOutcome::Unavailable(failure) => {
                            debug_assert_eq!(failure.origin.lane.provider, Provider::ANTIGRAVITY);
                            probe_errors = true;
                            timed_out |= failure.reason == UnavailableReason::Timeout;
                            identity_unavailable |=
                                failure.reason == UnavailableReason::IdentityUnavailable;
                        }
                    }
                }
            })
            .await;
            timed_out |= result.is_err();
        }
    }

    let deduped = dedup_hub_probes(probed);
    if !deduped.is_empty() {
        let mut providers = cache_probes(data_dir, deduped, &cached);
        if probe_errors {
            append_stale_missing_accounts(&mut providers, cached.clone());
        }
        // Keep active CLI / Kettu sandbox accounts uncovered by the live IDE hub
        // from being demoted to historical `switched` cards.
        let mut seen_uncovered = BTreeSet::new();
        let uncovered: Vec<Context> = all_contexts
            .iter()
            .filter(|ctx| {
                ctx.can_read_usage
                    && !providers.iter().any(|p| p.account_key == ctx.account)
                    && seen_uncovered.insert(ctx.account.clone())
            })
            .cloned()
            .collect();
        if !uncovered.is_empty() {
            if enable_agy_cli
                && let Ok(cli_cards) = fetch_via_agy_cli_for_contexts(
                    data_dir,
                    &uncovered,
                    force,
                    all_contexts.len() > 1,
                )
                .await
            {
                for card in cli_cards {
                    if !providers.iter().any(|p| p.account_key == card.account_key) {
                        providers.push(card);
                    }
                }
            }
            for ctx in &uncovered {
                if providers.iter().any(|p| p.account_key == ctx.account) {
                    continue;
                }
                if let Some(mut restored) = read_recent_agy_cli_cache(data_dir, ctx).or_else(|| {
                    cached
                        .iter()
                        .find(|q| q.account_key == ctx.account)
                        .cloned()
                }) {
                    restored.account_state = None;
                    restored.reason = Some("stale".into());
                    apply_sandbox_labels(
                        std::slice::from_mut(&mut restored),
                        all_contexts,
                        kettu_labels,
                    );
                    let lane_id = sandbox_lane_id(ctx);
                    super::store::retain_active_lane_snapshot(data_dir, &restored, &lane_id);
                    providers.push(restored);
                }
            }
        }
        apply_sandbox_labels(&mut providers, all_contexts, kettu_labels);
        return providers;
    }

    let mut reason = if hubs.is_empty() {
        "hub_not_running"
    } else if identity_unavailable {
        "identity_unavailable"
    } else if timed_out {
        "timeout"
    } else {
        "hub_quota_unavailable"
    };
    let mut source = "hub-rpc";
    if enable_agy_cli {
        match fetch_via_agy_cli(data_dir, roots, force).await {
            Ok(mut cli_quotas) => {
                apply_sandbox_labels(&mut cli_quotas, all_contexts, kettu_labels);
                return cli_quotas;
            }
            Err(CliError::NoIdentity) => {}
            Err(error) => {
                reason = error.reason();
                source = "agy-cli";
            }
        }
    }
    if !cached.is_empty() {
        apply_sandbox_labels(&mut cached, all_contexts, kettu_labels);
        return cached;
    }
    vec![default_unavailable_quota(
        reason,
        source,
        "antigravity:default",
    )]
}

fn extract_antigravity_plan(status: &Value) -> Option<String> {
    normalize_tier(
        &status["userStatus"]["userTier"],
        status
            .pointer("/userStatus/planStatus/planInfo/planName")
            .and_then(Value::as_str),
    )
}

fn normalize_tier(tier: &Value, fallback: Option<&str>) -> Option<String> {
    let tier_id = tier["id"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let name = tier["name"]
        .as_str()
        .or(fallback)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if tier_id == "g1-ultra-lite-tier"
        || tier_id.contains("ultra-lite")
        || tier_id.contains("ultra_lite")
        || tier_id.contains("ultra-5x")
        || tier_id.contains("ultra_5x")
    {
        return Some("Google AI Ultra 5x".to_owned());
    }
    if tier_id == "g1-ultra-tier" || tier_id.contains("ultra-20x") || tier_id.contains("ultra_20x")
    {
        return Some("Google AI Ultra 20x".to_owned());
    }
    let description = tier["description"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if name.is_some_and(|s| s.eq_ignore_ascii_case("Google AI Ultra")) {
        for multiplier in ["20x", "5x"] {
            if description.contains(multiplier) {
                return Some(format!("Google AI Ultra {multiplier}"));
            }
        }
    }
    if tier_id == "g1-pro-tier" && !name.is_some_and(|n| n.starts_with("Google AI Pro")) {
        return Some("Google AI Pro".to_owned());
    }
    name.filter(|n| {
        n.len() <= 64
            && n.chars()
                .all(|c| c.is_alphanumeric() || " ·-+()._".contains(c))
    })
    .map(str::to_owned)
}

fn classify_bucket(bucket: &Value, group_name: &str) -> (String, String) {
    let id = bucket["bucketId"]
        .as_str()
        .or_else(|| bucket["id"].as_str())
        .unwrap_or_default()
        .trim();
    let lower_id = id.to_ascii_lowercase();
    let mut window = bucket["window"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if window.is_empty() {
        if lower_id.ends_with("-5h") || lower_id.ends_with("_5h") {
            "5h".clone_into(&mut window);
        } else if lower_id.ends_with("-weekly") || lower_id.ends_with("_weekly") {
            "weekly".clone_into(&mut window);
        } else if lower_id.ends_with("-daily")
            || lower_id.ends_with("_daily")
            || lower_id.ends_with("-1d")
            || lower_id.ends_with("_1d")
        {
            "daily".clone_into(&mut window);
        }
    }

    let (period, minutes) = match window.as_str() {
        "5h" => ("5 小时", Some(300_u32)),
        "daily" | "1d" => ("每日", Some(1440)),
        "weekly" | "7d" => ("每周", Some(10_080)),
        _ => {
            let fallback = bucket["displayName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or((!id.is_empty()).then_some(id))
                .unwrap_or("额度");
            (fallback, None)
        }
    };

    let group = if lower_id.contains("argon") {
        "Argon".to_owned()
    } else if lower_id.starts_with("gemini-") || lower_id.starts_with("gemini_") {
        "Gemini".to_owned()
    } else if lower_id.starts_with("3p-") || lower_id.starts_with("3p_") {
        "Claude".to_owned()
    } else {
        group_name.replace('·', " ").trim().to_owned()
    };

    let label = if group.is_empty() {
        period.to_owned()
    } else {
        format!("{group} · {period}")
    };

    // Map primary Gemini 5h / weekly buckets to canonical `session` / `weekly`
    // so auto-sampling, change history, and capacity estimation stay single-window per kind.
    let kind = if group == "Gemini" && minutes == Some(300) {
        "session".to_owned()
    } else if group == "Gemini" && minutes == Some(10_080) {
        "weekly".to_owned()
    } else if id.is_empty() {
        format!("bucket:{label}")
    } else {
        format!("bucket:{id}")
    };

    (kind, label)
}

fn parse_windows(root: &Value) -> Vec<QuotaWindow> {
    let mut seen = BTreeSet::new();
    let mut windows = Vec::new();
    if let Some(groups) = root
        .pointer("/response/groups")
        .or_else(|| root.pointer("/command/data/groups"))
        .or_else(|| root.pointer("/data/groups"))
        .or_else(|| root.get("groups"))
        .and_then(Value::as_array)
    {
        for group in groups {
            let name = group["displayName"].as_str().unwrap_or_default().trim();
            if let Some(buckets) = group["buckets"].as_array() {
                for bucket in buckets
                    .iter()
                    .filter(|b| b["disabled"].as_bool() != Some(true))
                {
                    let (kind, label) = classify_bucket(bucket, name);
                    if let Some(window) = parse_window(bucket, kind, label) {
                        if seen.insert(window.kind.clone()) {
                            windows.push(window);
                        }
                    }
                }
            }
        }
    }
    if windows.is_empty() {
        if let Some(models) = root
            .pointer("/userStatus/cascadeModelConfigData/clientModelConfigs")
            .and_then(Value::as_array)
        {
            for model in models {
                let Some(label) = model["label"].as_str() else {
                    continue;
                };
                if let Some(window) = parse_window(
                    &model["quotaInfo"],
                    format!("model:{label}"),
                    label.to_owned(),
                ) {
                    if seen.insert(window.kind.clone()) {
                        windows.push(window);
                    }
                }
            }
        }
    }
    windows
}

fn parse_window(value: &Value, kind: String, label: String) -> Option<QuotaWindow> {
    let remaining = pick_f64(value, &["remainingFraction", "remaining_fraction"])?;
    Some(QuotaWindow {
        kind,
        label,
        used_percent: (1.0 - remaining.clamp(0.0, 1.0)) * 100.0,
        resets_at: parse_epoch_iso(value.get("resetTime").or_else(|| value.get("reset_time"))),
        amounts: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trial_probe(key: &str) -> HubProbeResult {
        HubProbeResult {
            account_key: key.into(),
            is_cli: true,
            plan: Some("Google AI Pro · Trial".into()),
            windows: vec![QuotaWindow {
                kind: "session".into(),
                label: "Gemini".into(),
                used_percent: 12.0,
                resets_at: None,
                amounts: None,
            }],
            fetched_at: Utc::now(),
            lane_id: format!("cli-hub:test:{key}"),
        }
    }

    #[tokio::test]
    async fn dead_hubs_recover_trusted_accounts_or_report_not_running() -> anyhow::Result<()> {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        for pid in [u32::MAX, u32::MAX - 1] {
            fs::write(
                dir.join(format!("hub_{pid}.json")),
                r#"{"csrfToken":"test","httpPort":1}"#,
            )?;
        }
        let candidates = hubs(BTreeSet::from([dir.to_owned()]));
        assert!(candidates.is_empty());
        let missing = fetch_from_hubs(
            dir,
            &candidates,
            read_all_antigravity_caches(dir),
            false,
            false,
            &[],
        )
        .await;
        assert!(!missing[0].available);
        assert_eq!(missing[0].reason.as_deref(), Some("hub_not_running"));

        let key = "antigravity:1111222233334444";
        let (primary, _) = build_provider_from_probe(trial_probe(key), 0, 0);
        write_cached_provider(dir, &primary);
        cache_probes(dir, vec![trial_probe("antigravity:5555666677778888")], &[]);
        let cards = fetch_from_hubs(
            dir,
            &candidates,
            read_all_antigravity_caches(dir),
            true,
            false,
            &[],
        )
        .await;
        assert_eq!(cards.len(), 2);
        let restored = cards
            .iter()
            .find(|card| card.account_key == key)
            .expect("primary");
        assert_eq!(restored.fetched_at, primary.fetched_at);
        for q in cards {
            assert!(q.available);
            assert_eq!(q.reason.as_deref(), Some("cached_hub_not_running"));
            assert_eq!(q.plan_type.as_deref(), Some("Google AI Pro · Trial"));
            assert_eq!(q.windows.len(), 1);
        }
        Ok(())
    }

    #[test]
    fn partial_hub_refresh_preserves_only_matching_membership() -> anyhow::Result<()> {
        let data = tempfile::tempdir()?;
        let key = "antigravity:1111222233334444";
        let other_key = "antigravity:5555666677778888";
        let dir = data.path();
        let t0 = chrono::DateTime::parse_from_rfc3339("2026-12-25T10:00:00Z")?.with_timezone(&Utc);
        let t1 = chrono::DateTime::parse_from_rfc3339("2026-12-25T10:05:00Z")?.with_timezone(&Utc);
        let t2 = chrono::DateTime::parse_from_rfc3339("2026-12-25T10:06:00Z")?.with_timezone(&Utc);

        let mut initial = trial_probe(key);
        initial.fetched_at = t0;
        cache_probes(dir, vec![initial], &[]);
        let cached = read_all_antigravity_caches(dir);

        let mut fresh = trial_probe(key);
        fresh.plan = None;
        fresh.windows[0].used_percent = 47.0;
        fresh.fetched_at = t1;

        let mut other = trial_probe(other_key);
        other.plan = None;
        other.fetched_at = t2;

        let cards = cache_probes(dir, vec![fresh, other], &cached);
        let card_primary = cards
            .iter()
            .find(|c| c.account_key == key)
            .expect("primary card");
        let card_other = cards
            .iter()
            .find(|c| c.account_key == other_key)
            .expect("other card");
        assert_eq!(
            card_primary.plan_type.as_deref(),
            Some("Google AI Pro · Trial")
        );
        assert!(card_other.plan_type.is_none());

        let saved = read_all_antigravity_caches(dir);
        let saved_primary = saved
            .iter()
            .find(|c| c.account_key == key)
            .expect("saved primary card");
        let saved_other = saved
            .iter()
            .find(|c| c.account_key == other_key)
            .expect("saved other card");
        assert_eq!(saved_primary.plan_type, card_primary.plan_type);
        assert!((saved_primary.windows[0].used_percent - 47.0).abs() < f64::EPSILON);
        assert!(saved_other.plan_type.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn hub_quota_success_status_timeout_preserves_verified_record_and_writes_nothing()
    -> anyhow::Result<()> {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let data = tempfile::tempdir()?;
        let dir = data.path();
        let key = "antigravity:1111222233334444";
        let mut cached_probe = trial_probe(key);
        cached_probe.is_cli = false;
        cache_probes(dir, vec![cached_probe], &[]);
        let before = super::super::store::for_dir(dir)
            .query_account("antigravity", key)?
            .and_then(|account| account.snapshot_json)
            .expect("cached Hub snapshot");

        let status_calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&status_calls);
        let app = axum::Router::new().fallback(move |request: axum::extract::Request| {
            let counter = Arc::clone(&counter);
            async move {
                if request.uri().path().ends_with("RetrieveUserQuotaSummary") {
                    return (
                        axum::http::StatusCode::OK,
                        axum::Json(json!({
                            "response": {"groups": [{
                                "displayName": "Gemini",
                                "buckets": [{
                                    "bucketId": "gemini-5h",
                                    "window": "5h",
                                    "remainingFraction": 0.42
                                }]
                            }]}
                        })),
                    );
                }
                counter.fetch_add(1, Ordering::SeqCst);
                (
                    axum::http::StatusCode::GATEWAY_TIMEOUT,
                    axum::Json(json!({})),
                )
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let candidate = HubCandidate {
            http_port: port,
            https_port: 0,
            csrf_token: "test".into(),
            is_cli: false,
            modified: SystemTime::now(),
        };
        let cards = fetch_from_hubs(
            dir,
            &[candidate],
            read_all_antigravity_caches(dir),
            false,
            false,
            &[],
        )
        .await;
        server.abort();

        assert_eq!(status_calls.load(Ordering::SeqCst), 2);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].account_key, key);
        assert_eq!(cards[0].plan_type.as_deref(), Some("Google AI Pro · Trial"));
        assert_eq!(cards[0].reason.as_deref(), Some("stale"));
        let after = super::super::store::for_dir(dir)
            .query_account("antigravity", key)?
            .and_then(|account| account.snapshot_json)
            .expect("preserved Hub snapshot");
        assert_eq!(after, before);
        assert_eq!(super::super::record_auto_samples(dir, &cards)?, 0);
        assert_eq!(
            super::super::store::for_dir(dir).query_all_samples()?.len(),
            0
        );
        Ok(())
    }

    #[test]
    fn partial_ide_probe_keeps_displaced_primary_membership() -> anyhow::Result<()> {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        let mut first = trial_probe("antigravity:1111222233334444");
        first.is_cli = false;
        cache_probes(dir, vec![first.clone()], &[]);
        let mut other = trial_probe("antigravity:5555666677778888");
        other.is_cli = false;
        other.plan = None;
        cache_probes(dir, vec![other], &read_all_antigravity_caches(dir));
        first.plan = None;
        let cards = cache_probes(dir, vec![first], &read_all_antigravity_caches(dir));
        assert_eq!(cards[0].plan_type.as_deref(), Some("Google AI Pro · Trial"));
        Ok(())
    }

    #[test]
    fn anonymous_cli_keys_are_stable_and_device_scoped() -> anyhow::Result<()> {
        let first = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let id = cli_key(first.path());
        assert_eq!(id, cli_key(first.path()));
        assert_ne!(id, cli_key(other.path()));
        assert!(id.starts_with("antigravity:cli:"));
        assert!(!id.contains(&crate::sync::device_id(first.path())?));
        Ok(())
    }

    #[test]
    fn wsl_host_language_server_cannot_preempt_local_cli() {
        assert!(host_language_server(true, "ls_123.json", false, true));
        assert!(!host_language_server(false, "ls_123.json", false, true));
        assert!(!host_language_server(true, "ls_123.json", false, false));
        assert!(!host_language_server(true, "hub_123.json", false, true));
        assert!(!host_language_server(true, "ls_123.json", true, true));
    }

    #[test]
    fn maps_primary_gemini_buckets_to_session_and_weekly() {
        let body = json!({
            "response": {
                "groups": [
                    {
                        "displayName": "Gemini",
                        "buckets": [
                            { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.72, "resetTime": "2026-12-12T05:00:00Z" },
                            { "bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.85, "resetTime": "2026-12-18T00:00:00Z" }
                        ]
                    },
                    {
                        "displayName": "Third Party",
                        "buckets": [
                            { "bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.50 },
                            { "bucketId": "argon-weekly", "window": "weekly", "remainingFraction": 0.90 }
                        ]
                    }
                ]
            }
        });
        let windows = parse_windows(&body);
        assert_eq!(windows.len(), 4);
        assert_eq!(windows[0].kind, "session");
        assert_eq!(windows[0].label, "Gemini · 5 小时");
        assert!((windows[0].used_percent - 28.0).abs() < 0.01);
        assert_eq!(windows[1].kind, "weekly");
        assert_eq!(windows[1].label, "Gemini · 每周");
        assert_eq!(windows[2].kind, "bucket:3p-5h");
        assert_eq!(windows[2].label, "Claude · 5 小时");
        assert_eq!(windows[3].kind, "bucket:argon-weekly");
        assert_eq!(windows[3].label, "Argon · 每周");
    }

    #[test]
    fn explicit_zero_remaining_fraction_parses_as_fully_used() {
        for zero in [json!(0), json!(0.0), json!("0"), json!("0.0")] {
            let bucket =
                json!({ "bucketId": "gemini-5h", "window": "5h", "remainingFraction": zero });
            let window = parse_window(&bucket, "session".into(), "Gemini".into())
                .expect("explicit zero is a real measurement");
            assert_eq!(window.used_percent, 100.0);
        }
        assert_eq!(
            pick_f64(&json!({ "remainingFraction": 0 }), &["remainingFraction"]),
            Some(0.0)
        );
        assert_eq!(
            pick_f64(
                &json!({ "remaining_fraction": 0.0 }),
                &["remainingFraction", "remaining_fraction"]
            ),
            Some(0.0)
        );
    }

    #[test]
    fn missing_remaining_fraction_is_dropped_not_reported_as_exhausted() {
        for bucket in [
            json!({ "bucketId": "3p-5h", "window": "5h" }),
            json!({ "bucketId": "3p-5h", "window": "5h", "remainingFraction": null }),
            json!({ "bucketId": "3p-5h", "window": "5h", "quotaInfo": {} }),
        ] {
            assert!(parse_window(&bucket, "bucket:3p-5h".into(), "Claude".into()).is_none());
        }
        let body = json!({
            "response": {
                "groups": [{
                    "displayName": "Claude",
                    "buckets": [
                        { "bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.25 },
                        { "bucketId": "3p-5h", "window": "5h" }
                    ]
                }]
            }
        });
        let windows = parse_windows(&body);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].kind, "bucket:3p-weekly");
        assert_eq!(windows[0].used_percent, 75.0);
    }

    #[test]
    fn disabled_buckets_never_produce_a_window_even_with_a_fraction() {
        let body = json!({
            "response": {
                "groups": [{
                    "displayName": "Claude",
                    "buckets": [
                        { "bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.4, "disabled": true },
                        { "bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0, "disabled": false }
                    ]
                }]
            }
        });
        let windows = parse_windows(&body);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].kind, "bucket:3p-weekly");
        assert_eq!(windows[0].used_percent, 100.0);
    }

    #[test]
    fn agy_cli_distinguishes_sign_out_from_malformed_output() {
        assert_eq!(
            parse_agy_cli_usage_json(r#"{"status":"NOT_SIGNED_IN"}"#).err(),
            Some(CliError::NotSignedIn)
        );
        assert_eq!(
            parse_agy_cli_usage_json("invalid").err(),
            Some(CliError::Unavailable)
        );
    }

    #[test]
    fn parses_agy_cli_usage_json_buckets() {
        let raw = r#"{
            "status": "SUCCESS",
            "command": {
                "data": {
                    "groups": [
                        {
                            "buckets": [
                                { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.6697, "reset_time": "2026-12-18T12:19:26Z" },
                                { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.9315, "reset_time": "2026-12-14T06:07:53Z" }
                            ]
                        },
                        {
                            "buckets": [
                                { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 1 },
                                { "id": "3p-5h", "window": "5h", "remaining_fraction": 0.5 }
                            ]
                        }
                    ]
                }
            }
        }"#;
        let windows = parse_agy_cli_usage_json(raw).expect("usage JSON");
        assert_eq!(windows.len(), 4);
        assert_eq!(windows[0].kind, "weekly");
        assert!((windows[0].used_percent - 33.03).abs() < 0.05);
        assert_eq!(windows[1].kind, "session");
        assert!((windows[1].used_percent - 6.85).abs() < 0.05);
        assert_eq!(windows[2].kind, "bucket:3p-weekly");
        assert_eq!(windows[3].kind, "bucket:3p-5h");
        assert!((windows[3].used_percent - 50.0).abs() < 0.05);
    }

    #[test]
    fn dedup_hub_probes_merges_same_account_and_splits_different_accounts() {
        let win = |pct: f64| {
            vec![QuotaWindow {
                kind: "session".into(),
                label: "Gemini · 5 小时".into(),
                used_percent: pct,
                resets_at: None,
                amounts: None,
            }]
        };
        // Same email hash across IDE + CLI -> collapses to IDE only.
        let same = dedup_hub_probes(vec![
            HubProbeResult {
                windows: win(12.0),
                plan: Some("Pro".into()),
                fetched_at: Utc::now(),
                account_key: "antigravity:aaaa1111aaaa1111".into(),
                is_cli: true,
                lane_id: "cli-hub:test-shared".into(),
            },
            HubProbeResult {
                windows: win(12.5),
                plan: Some("Pro".into()),
                fetched_at: Utc::now(),
                account_key: "antigravity:aaaa1111aaaa1111".into(),
                is_cli: false,
                lane_id: "ide-hub:test-shared".into(),
            },
        ]);
        assert_eq!(same.len(), 1);
        assert!(!same[0].is_cli);
        assert!((same[0].windows[0].used_percent - 12.5).abs() < 0.01);

        // Different email hashes across IDE + CLI -> keeps both cards independently.
        let diff = dedup_hub_probes(vec![
            HubProbeResult {
                windows: win(40.0),
                plan: None,
                fetched_at: Utc::now(),
                account_key: "antigravity:bbbb2222bbbb2222".into(),
                is_cli: true,
                lane_id: "cli-hub:test-b".into(),
            },
            HubProbeResult {
                windows: win(10.0),
                plan: Some("Pro".into()),
                fetched_at: Utc::now(),
                account_key: "antigravity:aaaa1111aaaa1111".into(),
                is_cli: false,
                lane_id: "ide-hub:test-a".into(),
            },
        ]);
        assert_eq!(diff.len(), 2);
        assert!(!diff[0].is_cli);
        assert_eq!(diff[0].account_key.as_str(), "antigravity:aaaa1111aaaa1111");
        assert!(diff[1].is_cli);
        assert_eq!(diff[1].account_key.as_str(), "antigravity:bbbb2222bbbb2222");
    }

    #[test]
    fn distinguishes_antigravity_ultra_5x_and_20x_by_user_tier_id() {
        let ultra_5x = json!({
            "userStatus": {
                "userTier": {
                    "id": "g1-ultra-lite-tier",
                    "name": "Google AI Ultra"
                }
            }
        });
        assert_eq!(
            extract_antigravity_plan(&ultra_5x).as_deref(),
            Some("Google AI Ultra 5x")
        );

        let ultra_20x = json!({
            "userStatus": {
                "userTier": {
                    "id": "g1-ultra-tier",
                    "name": "Google AI Ultra"
                }
            }
        });
        assert_eq!(
            extract_antigravity_plan(&ultra_20x).as_deref(),
            Some("Google AI Ultra 20x")
        );

        let pro_trial = json!({
            "userStatus": {
                "userTier": {
                    "id": "g1-pro-tier",
                    "name": "Google AI Pro · Trial"
                }
            }
        });
        assert_eq!(
            extract_antigravity_plan(&pro_trial).as_deref(),
            Some("Google AI Pro · Trial")
        );
    }

    #[test]
    fn hubs_discovers_kettu_cli_daemon_json_with_subclient_type() -> std::io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let daemon = tmp.path().join("daemon");
        fs::create_dir_all(&daemon)?;
        let pid = std::process::id();
        fs::write(
            daemon.join("cli_58104.json"),
            format!(
                r#"{{"pid":{pid},"httpsPort":0,"httpPort":58104,"lsVersion":"1.6.1","csrfToken":"tok","subclientType":"cli"}}"#
            ),
        )?;
        let found = hubs(BTreeSet::from([daemon]));
        assert_eq!(found.len(), 1);
        assert!(found[0].is_cli);
        assert_eq!(found[0].http_port, 58104);
        assert_eq!(found[0].https_port, 0);
        Ok(())
    }

    #[tokio::test]
    async fn live_ide_hub_preserves_uncovered_kettu_sandbox_account_as_active() -> anyhow::Result<()>
    {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        let sandbox_home = dir.join(".kettu/agents/antigravity~agent");
        let sandbox_cli = sandbox_home.join(".gemini/antigravity-cli");
        fs::create_dir_all(&sandbox_cli)?;
        fs::write(
            sandbox_cli.join("antigravity-oauth-token"),
            r#"{"id_token_email":"sandbox@example.com","refresh_token":"tok"}"#,
        )?;
        let sandbox_key = identity::account_key("sandbox@example.com").expect("sandbox key");
        // Seed the sandbox account on the main `hub-rpc` lane (simulating pre-fix state)
        // so that when the IDE hub reports another account on `hub-rpc`, the store marks
        // the displaced account `switched` unless a persistent sandbox lane is established.
        let mut initial_sandbox = trial_probe(&sandbox_key);
        initial_sandbox.is_cli = false;
        initial_sandbox.lane_id = "hub-rpc".into();
        cache_probes(dir, vec![initial_sandbox], &[]);

        let app = axum::Router::new().fallback(|request: axum::extract::Request| async move {
            if request.uri().path().ends_with("RetrieveUserQuotaSummary") {
                return (
                    axum::http::StatusCode::OK,
                    axum::Json(json!({
                        "response": {"groups": [{
                            "displayName": "Gemini",
                            "buckets": [{
                                "bucketId": "gemini-5h",
                                "window": "5h",
                                "remainingFraction": 0.80
                            }]
                        }]}
                    })),
                );
            }
            (
                axum::http::StatusCode::OK,
                axum::Json(json!({
                    "userStatus": {
                        "email": "ide@example.com",
                        "userTier": { "id": "g1-ultra-lite-tier", "name": "Google AI Ultra" }
                    }
                })),
            )
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let candidate = HubCandidate {
            http_port: port,
            https_port: 0,
            csrf_token: "test".into(),
            is_cli: false,
            modified: SystemTime::now(),
        };
        let ide_key = identity::account_key("ide@example.com").expect("ide key");

        // Run TWO consecutive rounds to prove round 2 does NOT demote the sandbox to `switched`.
        for round in 1..=2 {
            let cards = fetch_from_hubs(
                dir,
                std::slice::from_ref(&candidate),
                read_all_antigravity_caches(dir),
                false,
                false,
                std::slice::from_ref(&sandbox_cli),
            )
            .await;

            assert!(
                cards
                    .iter()
                    .any(|c| c.account_key == ide_key && c.available),
                "round {round}: IDE card missing"
            );
            let sandbox_card = cards
                .iter()
                .find(|c| c.account_key == sandbox_key)
                .unwrap_or_else(|| panic!("round {round}: uncovered Kettu sandbox missing"));
            assert!(sandbox_card.available);
            assert_eq!(
                sandbox_card.account_state, None,
                "round {round}: must stay current"
            );
            assert_eq!(sandbox_card.reason.as_deref(), Some("stale"));
            let persisted = super::super::store::for_dir(dir)
                .query_account("antigravity", &sandbox_key)?
                .expect("persisted sandbox account");
            assert_eq!(
                persisted.lifecycle,
                dm_store::quota_db::AccountLifecycle::Active,
                "round {round}: database lifecycle must remain Active"
            );
        }
        server.abort();
        Ok(())
    }
}
