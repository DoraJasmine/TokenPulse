//! Zero-manual-setup SSH remote node provisioning & built-in SSH tunnel manager.
//!
//! Workflow (mirrors VS Code Remote / Codex / ZCode):
//! 1. Connect over SSH (key auth or one-time `SSH_ASKPASS` password, never stored on disk),
//!    probe remote OS/arch/systemd/existing `TokenPulse` version, and optionally deploy local pubkey.
//! 2. Obtain Linux `.deb` package locally (local file, local cache, or GitHub Releases via local
//!    network/proxy) and stream it over SSH stdin to extract `tokenpulse` into `~/.local/bin`
//!    without requiring `sudo` or remote internet access.
//! 3. Generate a fresh 32-byte pairing token and merge read-only `RemoteNode` settings into the
//!    remote binary's data directory via stdin (never visible in remote `ps` arguments).
//! 4. Start or restart the remote background service (`systemd --user` or `tokenpulse web -d`).
//! 5. Save the paired peer locally (direct HTTP or auto-managed local SSH tunnel) and probe live
//!    connectivity immediately.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener as StdTcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use chrono::Utc;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::app_settings::{AppSettings, SessionPeerEntry, SshTunnelConfig};
use crate::http_download::{
    download_file_resilient, fetch_text_with_retry, resolve_latest_tag_via_redirect,
};
use crate::remote_node::RemoteNodeService;
use crate::routes::AppState;
use crate::updater::parse_sha256sums;

const SSH_CMD_TIMEOUT: Duration = Duration::from_secs(60);
const SSH_UPLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const REPO_SLUG: &str = "DoraJasmine/TokenPulse";
const RELEASE_DOWNLOAD_BASE: &str = "https://github.com/DoraJasmine/TokenPulse/releases/download";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatusSnapshot {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity_file: String,
    pub remote_port: u16,
    pub running: bool,
    pub local_url: Option<String>,
    pub error: Option<String>,
}

struct ActiveTunnel {
    config: SshTunnelConfig,
    local_port: u16,
    cancel: CancellationToken,
    state: Arc<Mutex<TunnelLiveState>>,
    task: JoinHandle<()>,
}

struct TunnelLiveState {
    running: bool,
    error: Option<String>,
}

impl Drop for ActiveTunnel {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

/// Manages persistent background `ssh -N -L` loopback tunnels for peers configured in `tunnel` mode.
pub(crate) struct TunnelManager {
    shutdown: CancellationToken,
    tunnels: Mutex<HashMap<String, ActiveTunnel>>,
}

impl TunnelManager {
    pub(crate) fn new(shutdown: CancellationToken) -> Self {
        Self {
            shutdown,
            tunnels: Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, ActiveTunnel>> {
        self.tunnels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Reconcile running SSH tunnels against the current `session_peers` list.
    pub(crate) fn sync_peers(&self, peers: &[SessionPeerEntry]) {
        let mut map = self.lock();
        let desired: HashMap<String, SshTunnelConfig> = peers
            .iter()
            .filter_map(|p| p.ssh_tunnel.clone().map(|cfg| (p.device.clone(), cfg)))
            .collect();

        // Remove tunnels for removed peers or peers whose tunnel config changed.
        map.retain(|device, active| desired.get(device) == Some(&active.config));

        for (device, cfg) in desired {
            if map.contains_key(&device) {
                continue;
            }
            if validate_ssh_target(&cfg.host, &cfg.user, &cfg.identity_file).is_err()
                || cfg.port == 0
                || cfg.remote_port == 0
            {
                continue;
            }
            if let Some(active) = spawn_tunnel(cfg, self.shutdown.child_token()) {
                map.insert(device, active);
            }
        }
    }

    /// Return the local loopback URL for a tunnel peer (if active).
    pub(crate) fn local_url_for(&self, device: &str) -> Option<String> {
        let map = self.lock();
        map.get(device)
            .map(|t| format!("http://127.0.0.1:{}", t.local_port))
    }

    /// Wait briefly until a peer's local SSH tunnel port accepts TCP connections.
    pub(crate) async fn wait_ready(&self, device: &str, timeout: Duration) -> bool {
        let port = {
            let map = self.lock();
            map.get(device).map(|t| t.local_port)
        };
        let Some(port) = port else {
            return false;
        };
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if TcpStream::connect((Ipv4Addr::LOCALHOST, port))
                .await
                .is_ok()
            {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        false
    }

    pub(crate) fn status_for(&self, device: &str, cfg: &SshTunnelConfig) -> TunnelStatusSnapshot {
        let map = self.lock();
        if let Some(active) = map.get(device) {
            let live = active
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            TunnelStatusSnapshot {
                host: cfg.host.clone(),
                port: cfg.port,
                user: cfg.user.clone(),
                identity_file: cfg.identity_file.clone(),
                remote_port: cfg.remote_port,
                running: live.running,
                local_url: Some(format!("http://127.0.0.1:{}", active.local_port)),
                error: live.error.clone(),
            }
        } else {
            TunnelStatusSnapshot {
                host: cfg.host.clone(),
                port: cfg.port,
                user: cfg.user.clone(),
                identity_file: cfg.identity_file.clone(),
                remote_port: cfg.remote_port,
                running: false,
                local_url: None,
                error: None,
            }
        }
    }
}

fn pick_ephemeral_port() -> Option<u16> {
    let listener = StdTcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    drop(listener);
    Some(port)
}

#[allow(clippy::too_many_lines)]
fn spawn_tunnel(config: SshTunnelConfig, cancel: CancellationToken) -> Option<ActiveTunnel> {
    let local_port = pick_ephemeral_port()?;
    let state = Arc::new(Mutex::new(TunnelLiveState {
        running: false,
        error: None,
    }));
    let task_state = Arc::clone(&state);
    let task_cancel = cancel.clone();
    let task_cfg = config.clone();

    let task = tokio::spawn(async move {
        let mut backoff = Duration::from_secs(2);
        while !task_cancel.is_cancelled() {
            let mut cmd = Command::new("ssh");
            cmd.args([
                "-N",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ExitOnForwardFailure=yes",
                "-o",
                "ServerAliveInterval=20",
                "-o",
                "ServerAliveCountMax=3",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-L",
                &format!("127.0.0.1:{local_port}:127.0.0.1:{}", task_cfg.remote_port),
                "-p",
                &task_cfg.port.to_string(),
            ]);
            if !task_cfg.user.trim().is_empty() {
                cmd.args(["-l", task_cfg.user.trim()]);
            }
            if !task_cfg.identity_file.trim().is_empty() {
                let normalized_key = normalize_identity_file(&task_cfg.identity_file);
                cmd.args(["-o", "IdentitiesOnly=yes", "-i", &normalized_key]);
            }
            cmd.args(["--", task_cfg.host.trim()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

            match cmd.spawn() {
                Ok(mut child) => {
                    // Wait briefly to see if ssh immediately fails or brings up the forwarded port.
                    let mut established = false;
                    for _ in 0..20 {
                        if task_cancel.is_cancelled() {
                            break;
                        }
                        if let Ok(Some(_)) = child.try_wait() {
                            break;
                        }
                        if TcpStream::connect((Ipv4Addr::LOCALHOST, local_port))
                            .await
                            .is_ok()
                        {
                            established = true;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                    if established {
                        backoff = Duration::from_secs(2);
                        if let Ok(mut guard) = task_state.lock() {
                            guard.running = true;
                            guard.error = None;
                        }
                    }

                    let mut stderr_pipe = child.stderr.take();
                    let exit_err = tokio::select! {
                        () = task_cancel.cancelled() => {
                            let _ = child.kill().await;
                            None
                        }
                        res = child.wait() => {
                            let mut err_buf = Vec::new();
                            if let Some(mut pipe) = stderr_pipe.take() {
                                let _ = pipe.read_to_end(&mut err_buf).await;
                            }
                            match res {
                                Ok(status) => {
                                    let stderr = String::from_utf8_lossy(&err_buf).trim().to_owned();
                                    Some(if stderr.is_empty() {
                                        format!("SSH 隧道已断开（exit {status}）")
                                    } else {
                                        stderr.lines().next().unwrap_or("SSH 隧道连接失败").to_owned()
                                    })
                                }
                                Err(err) => Some(format!("SSH 隧道进程异常: {err}")),
                            }
                        }
                    };
                    if let Ok(mut guard) = task_state.lock() {
                        guard.running = false;
                        if let Some(msg) = exit_err {
                            guard.error = Some(msg);
                        }
                    }
                }
                Err(err) => {
                    if let Ok(mut guard) = task_state.lock() {
                        guard.running = false;
                        guard.error = Some(format!("无法启动本机 ssh 命令: {err}"));
                    }
                }
            }

            if task_cancel.is_cancelled() {
                break;
            }
            tokio::select! {
                () = task_cancel.cancelled() => break,
                () = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    });

    Some(ActiveTunnel {
        config,
        local_port,
        cancel,
        state,
        task,
    })
}

// ---------------------------------------------------------------------------
// Remote SSH Provisioner
// ---------------------------------------------------------------------------

const fn default_ssh_port() -> u16 {
    22
}
const fn default_remote_port() -> u16 {
    3849
}
const fn default_web_port() -> u16 {
    3848
}
const fn default_true() -> bool {
    true
}
fn default_mode() -> String {
    "direct".to_owned()
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionRequest {
    pub device: String,
    pub ssh_host: String,
    #[serde(default = "default_ssh_port")]
    pub ssh_port: u16,
    #[serde(default)]
    pub ssh_user: String,
    #[serde(default)]
    pub identity_file: String,
    #[serde(default)]
    pub ssh_password: Option<String>,
    #[serde(default = "default_true")]
    pub install_ssh_key: bool,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    #[serde(default = "default_web_port")]
    pub web_port: u16,
    #[serde(default)]
    pub direct_url: String,
    #[serde(default)]
    pub local_package_path: String,
    #[serde(default)]
    pub force_reinstall: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionStep {
    pub id: String,
    pub title: String,
    pub status: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionJobState {
    pub running: bool,
    pub ok: Option<bool>,
    pub device: String,
    pub mode: String,
    pub steps: Vec<ProvisionStep>,
    pub error: Option<String>,
    pub logs: Vec<String>,
    pub updated_at: String,
}

impl Default for ProvisionJobState {
    fn default() -> Self {
        Self {
            running: false,
            ok: None,
            device: String::new(),
            mode: "direct".to_owned(),
            steps: Vec::new(),
            error: None,
            logs: Vec::new(),
            updated_at: Utc::now().to_rfc3339(),
        }
    }
}

pub(crate) struct ProvisionTracker {
    state: Mutex<ProvisionJobState>,
}

impl ProvisionTracker {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(ProvisionJobState::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, ProvisionJobState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(crate) fn snapshot(&self) -> ProvisionJobState {
        self.lock().clone()
    }

    fn begin(&self, device: &str, mode: &str) -> Result<ProvisionJobState, &'static str> {
        let mut guard = self.lock();
        if guard.running {
            return Err("provision_already_running");
        }
        *guard = ProvisionJobState {
            running: true,
            ok: None,
            device: device.to_owned(),
            mode: mode.to_owned(),
            steps: vec![
                ProvisionStep {
                    id: "ssh_probe".to_owned(),
                    title: "连接 SSH 并探测远端环境".to_owned(),
                    status: "pending".to_owned(),
                    detail: String::new(),
                },
                ProvisionStep {
                    id: "install_binary".to_owned(),
                    title: "准备并安装 TokenPulse 服务端（免 sudo）".to_owned(),
                    status: "pending".to_owned(),
                    detail: String::new(),
                },
                ProvisionStep {
                    id: "configure_remote".to_owned(),
                    title: "配置远程只读节点与随机访问令牌".to_owned(),
                    status: "pending".to_owned(),
                    detail: String::new(),
                },
                ProvisionStep {
                    id: "start_service".to_owned(),
                    title: "启动远程后台服务".to_owned(),
                    status: "pending".to_owned(),
                    detail: String::new(),
                },
                ProvisionStep {
                    id: "pair_and_verify".to_owned(),
                    title: "完成本机配对并验证连通性".to_owned(),
                    status: "pending".to_owned(),
                    detail: String::new(),
                },
            ],
            error: None,
            logs: Vec::new(),
            updated_at: Utc::now().to_rfc3339(),
        };
        Ok(guard.clone())
    }

    fn set_step(&self, id: &str, status: &str, detail: impl Into<String>) {
        let mut guard = self.lock();
        if let Some(step) = guard.steps.iter_mut().find(|s| s.id == id) {
            status.clone_into(&mut step.status);
            step.detail = detail.into();
        }
        guard.updated_at = Utc::now().to_rfc3339();
    }

    fn push_log(&self, line: impl Into<String>) {
        let mut guard = self.lock();
        let msg = line.into();
        if !msg.trim().is_empty() {
            guard.logs.push(msg);
            if guard.logs.len() > 80 {
                let excess = guard.logs.len() - 80;
                guard.logs.drain(0..excess);
            }
        }
        guard.updated_at = Utc::now().to_rfc3339();
    }

    fn finish_ok(&self) {
        let mut guard = self.lock();
        guard.running = false;
        guard.ok = Some(true);
        guard.error = None;
        guard.updated_at = Utc::now().to_rfc3339();
    }

    fn finish_err(&self, step_id: &str, err: impl Into<String>) {
        let msg = err.into();
        let mut guard = self.lock();
        if let Some(step) = guard.steps.iter_mut().find(|s| s.id == step_id) {
            "error".clone_into(&mut step.status);
            step.detail.clone_from(&msg);
        }
        guard.running = false;
        guard.ok = Some(false);
        guard.error = Some(msg);
        guard.updated_at = Utc::now().to_rfc3339();
    }
}

/// Validates SSH host/user/identity values to prevent OpenSSH option injection.
fn validate_ssh_target(host: &str, user: &str, identity_file: &str) -> Result<()> {
    let host = host.trim();
    if host.is_empty() {
        bail!("SSH 主机地址不能为空");
    }
    if host.starts_with('-')
        || host
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ';' | '|' | '&' | '`'))
    {
        bail!("SSH 主机地址包含非法字符");
    }
    let user = user.trim();
    if !user.is_empty()
        && (user.starts_with('-')
            || user
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ';' | '|' | '&' | '`')))
    {
        bail!("SSH 用户名包含非法字符");
    }
    let identity = identity_file.trim();
    if !identity.is_empty() && identity.chars().any(char::is_control) {
        bail!("私钥文件路径包含非法字符");
    }
    Ok(())
}

/// Expand leading `~/` or `~\` to the current user's home directory, and if the user
/// accidentally passed a `.pub` public key path to `-i`/`identityFile`, resolve it to
/// the matching private key when the sibling file exists.
fn normalize_identity_file(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let expanded = if trimmed == "~" {
        dirs::home_dir().map_or_else(|| trimmed.to_owned(), |h| h.display().to_string())
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        dirs::home_dir().map_or_else(
            || trimmed.to_owned(),
            |h| h.join(rest).display().to_string(),
        )
    } else {
        trimmed.to_owned()
    };
    if let Some(stem) = expanded
        .strip_suffix(".pub")
        .or_else(|| expanded.strip_suffix(".PUB"))
    {
        if !stem.is_empty() && Path::new(stem).is_file() {
            return stem.to_owned();
        }
    }
    expanded
}

/// Wrap a POSIX `sh` script so it runs reliably even when the remote user's default login
/// shell is non-POSIX (e.g. `fish`, `csh`, `tcsh`, `nushell`), while preserving SSH `stdin`
/// untouched for binary uploads or secret piping.
fn wrap_posix_sh(script: &str) -> String {
    let normalized = script.replace("\r\n", "\n");
    let encoded = base64::engine::general_purpose::STANDARD.encode(normalized.as_bytes());
    // Single-quoted argument contains only ASCII without `'` or `\`, so fish/bash/zsh/csh/nu
    // all pass it verbatim to `/bin/sh -c`, while `printf | base64 -d` leaves stdin untouched.
    format!("sh -c 'eval \"$(printf %s {encoded} | base64 -d)\"'")
}

/// Ephemeral `SSH_ASKPASS` helper that reads the secret from an inherited env var (never written to disk).
struct AskPassGuard {
    _dir: tempfile::TempDir,
    script_path: PathBuf,
    secret: String,
}

impl AskPassGuard {
    fn create(password: &str) -> Result<Self> {
        let dir = tempfile::tempdir().context("创建临时 SSH_ASKPASS 目录失败")?;
        #[cfg(windows)]
        let script_path = {
            let path = dir.path().join("askpass.cmd");
            // Delegate printing to PowerShell so passwords containing `&`, `|`, `<`, `>`, `^`, `!`, `%`,
            // quotes, or spaces are never mangled by cmd.exe expansion.
            let ps_exe = std::env::var_os("SystemRoot")
                .map(PathBuf::from)
                .map(|root| root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
                .filter(|p| p.is_file())
                .map_or_else(|| "powershell.exe".to_owned(), |p| p.display().to_string());
            let cmd_body = format!(
                "@echo off\r\n\"{ps_exe}\" -NoProfile -NonInteractive -Command \"[Console]::Out.WriteLine($env:TOKENPULSE_ASKPASS_SECRET)\"\r\n"
            );
            std::fs::write(&path, cmd_body.as_bytes()).context("写入临时 askpass 脚本失败")?;
            path
        };
        #[cfg(not(windows))]
        let script_path = {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.path().join("askpass.sh");
            std::fs::write(
                &path,
                "#!/bin/sh\nprintf '%s\\n' \"$TOKENPULSE_ASKPASS_SECRET\"\n",
            )
            .context("写入临时 askpass 脚本失败")?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                .context("设置 askpass 脚本权限失败")?;
            path
        };
        Ok(Self {
            _dir: dir,
            script_path,
            secret: password.to_owned(),
        })
    }
}

struct SshConnParams<'a> {
    host: &'a str,
    port: u16,
    user: &'a str,
    identity_file: &'a str,
    askpass: Option<&'a AskPassGuard>,
}

struct SshExecResult {
    stdout: String,
    stderr: String,
    success: bool,
}

async fn run_ssh_command(
    conn: &SshConnParams<'_>,
    remote_cmd: &str,
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
) -> Result<SshExecResult> {
    let mut cmd = Command::new("ssh");
    cmd.args([
        "-T",
        "-o",
        "ConnectTimeout=12",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-p",
        &conn.port.to_string(),
    ]);
    if let Some(askpass) = conn.askpass {
        cmd.args([
            "-o",
            "BatchMode=no",
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
        ]);
        cmd.env("SSH_ASKPASS", &askpass.script_path);
        cmd.env("SSH_ASKPASS_REQUIRE", "force");
        cmd.env("DISPLAY", "tokenpulse:0");
        cmd.env("TOKENPULSE_ASKPASS_SECRET", &askpass.secret);
    } else {
        cmd.args(["-o", "BatchMode=yes"]);
    }
    if !conn.user.trim().is_empty() {
        cmd.args(["-l", conn.user.trim()]);
    }
    if conn.askpass.is_none() && !conn.identity_file.trim().is_empty() {
        let normalized = normalize_identity_file(conn.identity_file);
        cmd.args(["-o", "IdentitiesOnly=yes", "-i", &normalized]);
    }
    let wrapped_cmd = wrap_posix_sh(remote_cmd);
    cmd.args(["--", conn.host.trim(), &wrapped_cmd])
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .context("无法执行本机 ssh 命令，请确认系统已安装 OpenSSH 客户端")?;

    let mut stdin_handle = child.stdin.take();
    let payload = stdin_bytes.map(<[u8]>::to_vec);

    let fut = async move {
        if let (Some(mut stdin), Some(bytes)) = (stdin_handle.take(), payload) {
            let _ = stdin.write_all(&bytes).await;
            let _ = stdin.shutdown().await;
            drop(stdin);
        }
        child.wait_with_output().await
    };

    let output = tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| anyhow!("SSH 命令执行超时（超过 {} 秒）", timeout.as_secs()))?
        .context("等待 SSH 进程退出失败")?;

    Ok(SshExecResult {
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        success: output.status.success(),
    })
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Default)]
struct RemoteProbeInfo {
    os: String,
    arch: String,
    home: String,
    hostname: String,
    existing_ver: String,
    has_systemd: bool,
    has_dpkg_deb: bool,
    has_bsdtar: bool,
    has_ar: bool,
    has_python3: bool,
}

fn parse_probe_output(stdout: &str) -> RemoteProbeInfo {
    let mut info = RemoteProbeInfo::default();
    for line in stdout.lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let v = v.trim();
        match k.trim() {
            "OS" => v.clone_into(&mut info.os),
            "ARCH" => v.clone_into(&mut info.arch),
            "HOME_DIR" => v.clone_into(&mut info.home),
            "HOSTNAME" => v.clone_into(&mut info.hostname),
            "EXISTING_VER" => v.clone_into(&mut info.existing_ver),
            "HAS_SYSTEMD" => info.has_systemd = v == "1",
            "HAS_DPKG_DEB" => info.has_dpkg_deb = v == "1",
            "HAS_BSDTAR" => info.has_bsdtar = v == "1",
            "HAS_AR" => info.has_ar = v == "1",
            "HAS_PYTHON3" => info.has_python3 = v == "1",
            _ => {}
        }
    }
    info
}

fn map_linux_deb_arch(os: &str, arch: &str) -> Result<&'static str> {
    if !os.eq_ignore_ascii_case("linux") {
        bail!("当前一键部署支持 Linux 远程主机（检测到远端系统：{os} {arch}）");
    }
    match arch.trim() {
        "x86_64" | "amd64" => Ok("amd64"),
        "aarch64" | "arm64" => Ok("arm64"),
        other => bail!("暂不支持的远程 Linux 架构：{other}（当前预编译包支持 x86_64/amd64）"),
    }
}

struct LocalSshKeyInfo {
    private_key_path: PathBuf,
    pubkey: String,
    created_new: bool,
}

/// Extract the public key ONLY if `private_key` has NO passphrase (`-P ""`).
/// Returns `Ok(Some(pubkey))` for unencrypted keys, `Ok(None)` if encrypted/passphrase-protected.
async fn try_derive_unencrypted_pubkey(private_key: &Path) -> Option<String> {
    let mut cmd = Command::new("ssh-keygen");
    cmd.args(["-y", "-P", "", "-f"])
        .arg(private_key)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let out = cmd.output().await.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

async fn ensure_local_ssh_pubkey(preferred_identity: Option<&str>) -> Result<LocalSshKeyInfo> {
    // 1. If the user explicitly pointed to an unencrypted private key, reuse it.
    if let Some(raw) = preferred_identity.map(str::trim).filter(|s| !s.is_empty()) {
        let priv_str = normalize_identity_file(raw);
        let priv_path = PathBuf::from(&priv_str);
        if priv_path.is_file() {
            if let Some(pubkey) = try_derive_unencrypted_pubkey(&priv_path).await {
                return Ok(LocalSshKeyInfo {
                    private_key_path: priv_path,
                    pubkey,
                    created_new: false,
                });
            }
            // If the user's explicit key is passphrase-protected, fall through to create/use
            // TokenPulse's dedicated passwordless key so BatchMode=yes always succeeds without
            // modifying their personal encrypted key.
        }
    }

    let home = dirs::home_dir().context("无法确定本机用户主目录")?;
    let ssh_dir = home.join(".ssh");

    // 2. Prefer an existing unencrypted TokenPulse key, then existing unencrypted default keys.
    for base in ["tokenpulse_ed25519", "id_ed25519", "id_rsa"] {
        let priv_path = ssh_dir.join(base);
        if !priv_path.is_file() {
            continue;
        }
        if let Some(derived) = try_derive_unencrypted_pubkey(&priv_path).await {
            let pub_path = ssh_dir.join(format!("{base}.pub"));
            let pubkey = std::fs::read_to_string(&pub_path)
                .ok()
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| {
                    let _ = std::fs::write(&pub_path, format!("{derived}\n"));
                    derived
                });
            return Ok(LocalSshKeyInfo {
                private_key_path: priv_path,
                pubkey,
                created_new: false,
            });
        }
    }

    // 3. No unencrypted key exists (or existing personal keys are passphrase-protected):
    //    generate a dedicated passwordless `~/.ssh/tokenpulse_ed25519` keypair cleanly.
    std::fs::create_dir_all(&ssh_dir).context("创建本机 ~/.ssh 目录失败")?;
    let has_personal_key = ssh_dir.join("id_ed25519").is_file() || ssh_dir.join("id_rsa").is_file();
    let key_name = if has_personal_key {
        "tokenpulse_ed25519"
    } else {
        "id_ed25519"
    };
    let key_path = ssh_dir.join(key_name);
    let mut cmd = Command::new("ssh-keygen");
    cmd.args(["-t", "ed25519", "-N", "", "-C", "tokenpulse", "-f"])
        .arg(&key_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .await
        .context("调用 ssh-keygen 生成本机密钥失败")?;
    if !out.status.success() {
        bail!(
            "生成本机 SSH 密钥失败：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let pub_path = ssh_dir.join(format!("{key_name}.pub"));
    let text = std::fs::read_to_string(&pub_path).context("读取新生成的公钥失败")?;
    Ok(LocalSshKeyInfo {
        private_key_path: key_path,
        pubkey: text.trim().to_owned(),
        created_new: true,
    })
}

async fn has_passphrase_key_hint(identity_file: &str) -> bool {
    let candidate = if identity_file.trim().is_empty() {
        dirs::home_dir().map(|h| h.join(".ssh").join("id_ed25519"))
    } else {
        Some(PathBuf::from(normalize_identity_file(identity_file)))
    };
    let Some(path) = candidate.filter(|p| p.is_file()) else {
        return false;
    };
    try_derive_unencrypted_pubkey(&path).await.is_none()
}

#[allow(clippy::struct_excessive_bools)]
struct InstallKeyOutcome {
    key_path: String,
    created_new_key: bool,
    already_present: bool,
    verified_passwordless: bool,
    verify_error: Option<String>,
}

async fn install_local_pubkey_remote(
    host: &str,
    port: u16,
    user: &str,
    preferred_identity: Option<&str>,
    askpass: &AskPassGuard,
) -> Result<InstallKeyOutcome> {
    let key_info = ensure_local_ssh_pubkey(preferred_identity).await?;
    let key_path = key_info.private_key_path.display().to_string();

    let pw_conn = SshConnParams {
        host,
        port,
        user,
        identity_file: "",
        askpass: Some(askpass),
    };
    let auth_script = r#"set -e
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"
KEY="$(cat)"
if grep -qxF "$KEY" "$HOME/.ssh/authorized_keys" 2>/dev/null; then
  printf 'TOKENPULSE_KEY_STATUS=EXISTS\n'
else
  printf '%s\n' "$KEY" >> "$HOME/.ssh/authorized_keys"
  printf 'TOKENPULSE_KEY_STATUS=ADDED\n'
fi
"#;

    let res = run_ssh_command(
        &pw_conn,
        auth_script,
        Some(format!("{}\n", key_info.pubkey).as_bytes()),
        SSH_CMD_TIMEOUT,
    )
    .await?;
    if !res.success {
        bail!("{}", friendly_ssh_error(&res.stderr, true));
    }

    let already_present = res.stdout.contains("TOKENPULSE_KEY_STATUS=EXISTS");

    // Verify passwordless login immediately using the exact private key we just authorized.
    let key_conn = SshConnParams {
        host,
        port,
        user,
        identity_file: &key_path,
        askpass: None,
    };
    let (verified_passwordless, verify_error) =
        match run_ssh_command(&key_conn, "true", None, Duration::from_secs(12)).await {
            Ok(test_r) if test_r.success => (true, None),
            Ok(test_r) => (false, Some(friendly_ssh_error(&test_r.stderr, false))),
            Err(err) => (false, Some(err.to_string())),
        };

    Ok(InstallKeyOutcome {
        key_path,
        created_new_key: key_info.created_new,
        already_present,
        verified_passwordless,
        verify_error,
    })
}

enum PackagePayload {
    TarGz(Vec<u8>, String),
    Deb(Vec<u8>, String),
    RawBinary(Vec<u8>, String),
}

fn deb_arch_to_tar_arch(deb_arch: &str) -> &str {
    match deb_arch {
        "amd64" => "x86_64",
        "arm64" => "aarch64",
        other => other,
    }
}

fn is_gzip_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b
}

async fn download_deb_with_progress(
    url: &str,
    asset_name: &str,
    user_agent: &str,
    tmp_path: &Path,
    tracker: &ProvisionTracker,
) -> Result<crate::http_download::DownloadSummary> {
    download_file_resilient(url, user_agent, tmp_path, 0, 128 * 1024 * 1024, |prog| {
        #[allow(clippy::cast_precision_loss)]
        let dl_mb = (prog.downloaded_bytes as f64) / (1024.0 * 1024.0);
        #[allow(clippy::cast_precision_loss)]
        let tot_mb = (prog.total_bytes as f64) / (1024.0 * 1024.0);
        let msg = if prog.retrying {
            if prog.downloaded_bytes > 0 && prog.total_bytes > 0 {
                format!(
                    "下载波动，第 {}/{} 次自动断点续传 {asset_name}（{dl_mb:.1} / {tot_mb:.1} MB）…",
                    prog.attempt, prog.max_attempts
                )
            } else {
                format!(
                    "下载波动，第 {}/{} 次自动重试下载 {asset_name}…",
                    prog.attempt, prog.max_attempts
                )
            }
        } else if prog.total_bytes > 0 {
            format!(
                "正在下载 {asset_name}（{dl_mb:.1} / {tot_mb:.1} MB · {}%）…",
                prog.percent
            )
        } else {
            format!("正在下载 {asset_name}（{dl_mb:.1} MB）…")
        };
        tracker.set_step("install_binary", "running", msg);
    })
    .await
}

#[allow(clippy::too_many_lines)]
async fn load_or_download_package(
    data_dir: &Path,
    deb_arch: &str,
    local_override: &str,
    tracker: &ProvisionTracker,
) -> Result<PackagePayload> {
    let override_path = local_override.trim();
    if !override_path.is_empty() {
        let path = PathBuf::from(override_path);
        let bytes = std::fs::read(&path)
            .with_context(|| format!("无法读取指定的本地安装包：{}", path.display()))?;
        if bytes.len() < 1024 {
            bail!("指定的本地文件过小，不像有效的安装包或二进制文件");
        }
        let lower_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let is_targz = lower_name.ends_with(".tar.gz")
            || path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("tgz"))
            || is_gzip_bytes(&bytes);
        let is_deb = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("deb"))
            || bytes.starts_with(b"!<arch>\n");
        let label = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("local-package")
            .to_owned();
        return if is_targz {
            Ok(PackagePayload::TarGz(bytes, label))
        } else if is_deb {
            Ok(PackagePayload::Deb(bytes, label))
        } else {
            Ok(PackagePayload::RawBinary(bytes, label))
        };
    }

    let version = env!("CARGO_PKG_VERSION");
    let tar_arch = deb_arch_to_tar_arch(deb_arch);
    let cache_dir = data_dir.join("remote-dist");
    let _ = std::fs::create_dir_all(&cache_dir);

    let cached_tar = cache_dir.join(format!("tokenpulse-{version}-linux-{tar_arch}.tar.gz"));
    if let Ok(bytes) = std::fs::read(&cached_tar) {
        if is_gzip_bytes(&bytes) && bytes.len() > 100_000 {
            tracker.push_log(format!("命中本机通用安装包缓存：{}", cached_tar.display()));
            return Ok(PackagePayload::TarGz(
                bytes,
                format!("tokenpulse-{version}-linux-{tar_arch}.tar.gz（本机缓存）"),
            ));
        }
    }

    let cached_deb = cache_dir.join(format!("tokenpulse_{version}_{deb_arch}-headless.deb"));
    if let Ok(bytes) = std::fs::read(&cached_deb) {
        if bytes.starts_with(b"!<arch>\n") && bytes.len() > 100_000 {
            tracker.push_log(format!("命中本机安装包缓存：{}", cached_deb.display()));
            return Ok(PackagePayload::Deb(
                bytes,
                format!("tokenpulse_{version}_{deb_arch}-headless.deb（本机缓存）"),
            ));
        }
    }

    tracker.push_log(format!(
        "本机未缓存 Linux 安装包，优先下载全发行版通用包 v{version}（.tar.gz 兼容 Arch/Fedora/Debian/Alpine，免 API 限流并支持系统代理与断点续传）…"
    ));
    let ua = format!("TokenPulse/{version}");

    let try_version_pair = |ver: &str| {
        let tar_name = format!("tokenpulse-{ver}-linux-{tar_arch}.tar.gz");
        let tar_url = format!("{RELEASE_DOWNLOAD_BASE}/v{ver}/{tar_name}");
        let deb_name = format!("tokenpulse_{ver}_{deb_arch}-headless.deb");
        let deb_url = format!("{RELEASE_DOWNLOAD_BASE}/v{ver}/{deb_name}");
        (tar_name, tar_url, deb_name, deb_url)
    };

    let mut target_ver = version.to_owned();
    let (mut tar_name, mut tar_url, mut deb_name, mut deb_url) = try_version_pair(&target_ver);
    let tmp_cache = cache_dir.join(format!(".tokenpulse-dl.{}.part", std::process::id()));

    tracker.push_log(format!("直连下载通用包：{tar_url}"));
    let (asset_name, is_tar, summary) = match download_deb_with_progress(
        &tar_url, &tar_name, &ua, &tmp_cache, tracker,
    )
    .await
    {
        Ok(s) => (tar_name, true, s),
        Err(tar_err) if format!("{tar_err:#}").contains("HTTP 404") => {
            tracker.push_log(format!("未找到通用 .tar.gz，回退尝试 .deb：{deb_url}"));
            match download_deb_with_progress(&deb_url, &deb_name, &ua, &tmp_cache, tracker).await {
                Ok(s) => (deb_name, false, s),
                Err(deb_err) if format!("{deb_err:#}").contains("HTTP 404") => {
                    tracker.push_log(format!(
                            "v{version} 尚未发布预编译资产（HTTP 404），正在通过 releases/latest 重定向解析最新可用版本…"
                        ));
                    let latest_ver =
                        resolve_latest_tag_via_redirect(REPO_SLUG, &ua, Duration::from_secs(15))
                            .await
                            .context("无法解析最新 Release 版本号")?;
                    target_ver = latest_ver;
                    let pair = try_version_pair(&target_ver);
                    tar_name = pair.0;
                    tar_url = pair.1;
                    deb_name = pair.2;
                    deb_url = pair.3;
                    tracker.push_log(format!("改用最新版本下载：{tar_url}"));
                    match download_deb_with_progress(&tar_url, &tar_name, &ua, &tmp_cache, tracker)
                        .await
                    {
                        Ok(s) => (tar_name, true, s),
                        Err(e) if format!("{e:#}").contains("HTTP 404") => {
                            tracker.push_log(format!("回退下载最新版本 .deb：{deb_url}"));
                            let s = download_deb_with_progress(
                                &deb_url, &deb_name, &ua, &tmp_cache, tracker,
                            )
                            .await
                            .with_context(|| format!("下载 {deb_name} 失败"))?;
                            (deb_name, false, s)
                        }
                        Err(e) => return Err(e).with_context(|| format!("下载 {tar_name} 失败")),
                    }
                }
                Err(e) => return Err(e),
            }
        }
        Err(err) => return Err(err),
    };

    if let Some(proxy) = &summary.via_proxy {
        tracker.push_log(format!("已通过本机系统代理 {proxy} 完成下载"));
    }

    // Best-effort SHA-256 verification against SHA256SUMS.txt from the same release.
    let sums_url = format!("{RELEASE_DOWNLOAD_BASE}/v{target_ver}/SHA256SUMS.txt");
    if let Ok(sums_txt) = fetch_text_with_retry(&sums_url, &ua, Duration::from_secs(15)).await {
        if let Some(expected) = parse_sha256sums(&sums_txt, &asset_name) {
            if !summary.sha256_hex.eq_ignore_ascii_case(&expected) {
                let _ = std::fs::remove_file(&tmp_cache);
                bail!(
                    "下载的 Linux 安装包 SHA-256 校验失败（预期 {}…，实际 {}…），已删除损坏文件",
                    &expected[..12],
                    &summary.sha256_hex[..12]
                );
            }
            tracker.push_log("安装包 SHA-256 完整性校验通过");
        }
    }

    let bytes = std::fs::read(&tmp_cache).context("读取下载的 Linux 安装包失败")?;
    if is_tar {
        if !is_gzip_bytes(&bytes) || bytes.len() < 100_000 {
            let _ = std::fs::remove_file(&tmp_cache);
            bail!("下载的文件不是有效的 .tar.gz 压缩包");
        }
        let _ = std::fs::rename(&tmp_cache, &cached_tar);
        Ok(PackagePayload::TarGz(bytes, asset_name))
    } else {
        if !bytes.starts_with(b"!<arch>\n") || bytes.len() < 100_000 {
            let _ = std::fs::remove_file(&tmp_cache);
            bail!("下载的文件不是有效的 Debian .deb 归档");
        }
        let _ = std::fs::rename(&tmp_cache, &cached_deb);
        Ok(PackagePayload::Deb(bytes, asset_name))
    }
}

fn friendly_ssh_error(stderr: &str, used_password: bool) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("load key") && lower.contains("invalid format") {
        if lower.contains(".pub") {
            return "私钥路径配置错误：检测到加载了 .pub 公钥文件（invalid format）。SSH 认证需要填写不带 .pub 后缀的私钥文件（如 id_ed25519），或点击下方改用「密码登录并自动配置密钥」。".to_owned();
        }
        return "本机 SSH 私钥格式无效（invalid format）。请检查私钥路径或 ~/.ssh/config 中的 IdentityFile，或改用「密码登录并自动配置密钥」。".to_owned();
    }
    if lower.contains("permission denied") {
        if used_password {
            return "SSH 认证被拒绝（密码不正确，或目标服务器禁用了密码登录）。".to_owned();
        }
        return "SSH 免密认证失败（Permission denied）。可切换「密码登录并自动配置密钥」，输入一次密码由软件自动完成免密配置。".to_owned();
    }
    if lower.contains("could not resolve hostname") {
        return "无法解析 SSH 主机名，请检查主机地址或网络。".to_owned();
    }
    if lower.contains("connection refused") {
        return "目标主机拒绝了 SSH 连接（Connection refused），请确认 SSH 服务已启动且端口正确。"
            .to_owned();
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return "SSH 连接超时，请检查目标主机 IP、端口与防火墙设置。".to_owned();
    }
    let first = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    if first.is_empty() {
        "SSH 连接失败，请检查主机地址、端口与凭据。".to_owned()
    } else {
        format!("SSH 连接失败：{first}")
    }
}

#[allow(clippy::too_many_lines)]
async fn execute_provision_job(
    req: ProvisionRequest,
    data_dir: PathBuf,
    remote_node: Arc<RemoteNodeService>,
    tracker: Arc<ProvisionTracker>,
) {
    let device = req.device.trim().to_owned();
    let host = req.ssh_host.trim().to_owned();
    let user = req.ssh_user.trim().to_owned();
    let mut identity_file = normalize_identity_file(&req.identity_file);
    let is_tunnel = req.mode.eq_ignore_ascii_case("tunnel");
    let remote_port = if req.remote_port == 0 {
        3849
    } else {
        req.remote_port
    };
    let web_port = if req.web_port == 0 {
        3848
    } else {
        req.web_port
    };

    let password_opt = req
        .ssh_password
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let askpass = match password_opt {
        Some(pw) => match AskPassGuard::create(pw) {
            Ok(guard) => Some(guard),
            Err(err) => {
                tracker.finish_err("ssh_probe", format!("{err}"));
                return;
            }
        },
        None => None,
    };

    let probe_conn = SshConnParams {
        host: &host,
        port: req.ssh_port,
        user: &user,
        identity_file: &identity_file,
        askpass: askpass.as_ref(),
    };

    // ------------------------------------------------------------------
    // Step 1: SSH Probe + Optional Public Key Installation
    // ------------------------------------------------------------------
    tracker.set_step(
        "ssh_probe",
        "running",
        format!("正在连接 {host}:{}…", req.ssh_port),
    );
    let probe_script = r#"set -e
printf 'OS=%s\n' "$(uname -s 2>/dev/null || echo unknown)"
printf 'ARCH=%s\n' "$(uname -m 2>/dev/null || echo unknown)"
printf 'HOME_DIR=%s\n' "$HOME"
printf 'HOSTNAME=%s\n' "$(hostname 2>/dev/null || echo remote)"
VER=""
if [ -x "$HOME/.local/bin/tokenpulse" ]; then
  VER="$("$HOME/.local/bin/tokenpulse" --version 2>/dev/null | head -n 1 || true)"
elif command -v tokenpulse >/dev/null 2>&1; then
  VER="$(tokenpulse --version 2>/dev/null | head -n 1 || true)"
fi
printf 'EXISTING_VER=%s\n' "$VER"
if systemctl --user show-environment >/dev/null 2>&1; then
  printf 'HAS_SYSTEMD=1\n'
else
  printf 'HAS_SYSTEMD=0\n'
fi
command -v dpkg-deb >/dev/null 2>&1 && printf 'HAS_DPKG_DEB=1\n' || printf 'HAS_DPKG_DEB=0\n'
command -v bsdtar >/dev/null 2>&1 && printf 'HAS_BSDTAR=1\n' || printf 'HAS_BSDTAR=0\n'
command -v ar >/dev/null 2>&1 && printf 'HAS_AR=1\n' || printf 'HAS_AR=0\n'
command -v python3 >/dev/null 2>&1 && printf 'HAS_PYTHON3=1\n' || printf 'HAS_PYTHON3=0\n'
"#;

    let probe_res = match run_ssh_command(&probe_conn, probe_script, None, SSH_CMD_TIMEOUT).await {
        Ok(res) if res.success => res,
        Ok(res) => {
            tracker.push_log(res.stderr.clone());
            let mut msg = friendly_ssh_error(&res.stderr, askpass.is_some());
            if askpass.is_none()
                && res
                    .stderr
                    .to_ascii_lowercase()
                    .contains("permission denied")
                && has_passphrase_key_hint(&identity_file).await
            {
                "检测到你的本机 SSH 私钥设有口令（passphrase），非交互免密模式无法弹窗输入口令。请点击下方「改用密码登录并自动配置免密密钥」，软件将自动生成专用无口令密钥（tokenpulse_ed25519）并完成配置，不会改动你的原有私钥。".clone_into(&mut msg);
            }
            tracker.finish_err("ssh_probe", msg);
            return;
        }
        Err(err) => {
            tracker.finish_err("ssh_probe", format!("{err}"));
            return;
        }
    };
    let probe = parse_probe_output(&probe_res.stdout);
    let deb_arch = match map_linux_deb_arch(&probe.os, &probe.arch) {
        Ok(a) => a,
        Err(err) => {
            tracker.finish_err("ssh_probe", format!("{err}"));
            return;
        }
    };

    let mut installed_pubkey_note = String::new();
    let mut use_key_after_install = false;
    if let Some(askpass_guard) = askpass.as_ref() {
        if req.install_ssh_key || is_tunnel {
            tracker.set_step(
                "ssh_probe",
                "running",
                "SSH 密码验证通过，正在自动生成/写入本机公钥并测试免密…",
            );
            match install_local_pubkey_remote(
                &host,
                req.ssh_port,
                &user,
                (!identity_file.is_empty()).then_some(identity_file.as_str()),
                askpass_guard,
            )
            .await
            {
                Ok(outcome) => {
                    identity_file = outcome.key_path;
                    if outcome.verified_passwordless {
                        use_key_after_install = true;
                        installed_pubkey_note = if outcome.created_new_key {
                            " · 已自动生成本机密钥并开启免密".to_owned()
                        } else if outcome.already_present {
                            " · 已验证免密密钥可用".to_owned()
                        } else {
                            " · 已写入本机公钥并验证免密通过".to_owned()
                        };
                    } else {
                        let detail = outcome
                            .verify_error
                            .unwrap_or_else(|| "免密测试未通过".to_owned());
                        tracker.push_log(format!("公钥已写入但免密验证未通过：{detail}"));
                        if is_tunnel {
                            tracker.finish_err(
                                "ssh_probe",
                                format!(
                                    "已写入公钥到 ~/.ssh/authorized_keys，但免密验证失败（{detail}）。请确认远端 sshd 允许 PubkeyAuthentication 且主目录权限正常。"
                                ),
                            );
                            return;
                        }
                        " · 已写入公钥（本次仍沿用密码完成部署）"
                            .clone_into(&mut installed_pubkey_note);
                    }
                }
                Err(err) => {
                    tracker.push_log(format!("自动配置免密密钥失败：{err}"));
                    if is_tunnel {
                        tracker.finish_err(
                            "ssh_probe",
                            format!("隧道模式需要免密密钥，自动配置失败：{err}"),
                        );
                        return;
                    }
                }
            }
        }
    }

    let active_conn = SshConnParams {
        host: &host,
        port: req.ssh_port,
        user: &user,
        identity_file: &identity_file,
        askpass: if use_key_after_install {
            None
        } else {
            askpass.as_ref()
        },
    };

    tracker.set_step(
        "ssh_probe",
        "done",
        format!(
            "{} {} ({}) · {}{}",
            probe.os,
            probe.arch,
            probe.hostname,
            if probe.has_systemd {
                "systemd --user"
            } else {
                "后台守护模式"
            },
            installed_pubkey_note
        ),
    );

    // ------------------------------------------------------------------
    // Step 2: Obtain package locally & stream-install over SSH (zero sudo)
    // ------------------------------------------------------------------
    let local_ver = env!("CARGO_PKG_VERSION");
    let already_installed = !req.force_reinstall
        && !probe.existing_ver.is_empty()
        && probe.existing_ver.contains(local_ver);

    if already_installed {
        tracker.set_step(
            "install_binary",
            "done",
            format!("远端已安装 {}，跳过上传", probe.existing_ver),
        );
    } else {
        tracker.set_step(
            "install_binary",
            "running",
            "正在准备 Linux 安装包并经 SSH 管道传输…",
        );
        let local_payload =
            load_or_download_package(&data_dir, deb_arch, &req.local_package_path, &tracker).await;

        match local_payload {
            Ok(payload) => {
                let (bytes, label, install_script) = match payload {
                    PackagePayload::TarGz(bytes, label) => {
                        let script = r#"set -eu
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/out" "$HOME/.local/bin"
tar -xzf - -C "$TMP/out"
BIN="$(find "$TMP/out" -maxdepth 3 -type f -name tokenpulse | head -n 1)"
[ -n "$BIN" ] && [ -f "$BIN" ] || { echo "tokenpulse binary missing in tarball" >&2; exit 1; }
install -m 0755 "$BIN" "$HOME/.local/bin/.tokenpulse.new.$$"
mv -f "$HOME/.local/bin/.tokenpulse.new.$$" "$HOME/.local/bin/tokenpulse"
ln -sf tokenpulse "$HOME/.local/bin/doramonitor"
"$HOME/.local/bin/tokenpulse" --version
"#;
                        (bytes, label, script)
                    }
                    PackagePayload::Deb(bytes, label) => {
                        if !probe.has_dpkg_deb && !probe.has_bsdtar && !probe.has_ar {
                            tracker.finish_err(
                                "install_binary",
                                "远端既没有 dpkg-deb、bsdtar 也没有 ar 命令，无法解压 .deb 包；可在高级选项中直接提供 Linux tokenpulse-cli 二进制文件。",
                            );
                            return;
                        }
                        let script = r#"set -eu
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/pkg.deb"
mkdir -p "$TMP/out" "$HOME/.local/bin"
if command -v dpkg-deb >/dev/null 2>&1; then
  dpkg-deb -x "$TMP/pkg.deb" "$TMP/out"
elif command -v bsdtar >/dev/null 2>&1; then
  bsdtar -xf "$TMP/pkg.deb" -C "$TMP"
  DATA_TAR="$(ls "$TMP"/data.tar.* 2>/dev/null | head -n 1)"
  [ -n "$DATA_TAR" ] || { echo "data.tar not found in deb" >&2; exit 1; }
  bsdtar -xf "$DATA_TAR" -C "$TMP/out"
else
  (cd "$TMP" && ar x pkg.deb)
  DATA_TAR="$(ls "$TMP"/data.tar.* 2>/dev/null | head -n 1)"
  [ -n "$DATA_TAR" ] || { echo "data.tar not found in deb" >&2; exit 1; }
  tar -xf "$DATA_TAR" -C "$TMP/out"
fi
BIN="$TMP/out/usr/bin/tokenpulse"
[ -f "$BIN" ] || { echo "usr/bin/tokenpulse missing in package" >&2; exit 1; }
install -m 0755 "$BIN" "$HOME/.local/bin/.tokenpulse.new.$$"
mv -f "$HOME/.local/bin/.tokenpulse.new.$$" "$HOME/.local/bin/tokenpulse"
ln -sf tokenpulse "$HOME/.local/bin/doramonitor"
"$HOME/.local/bin/tokenpulse" --version
"#;
                        (bytes, label, script)
                    }
                    PackagePayload::RawBinary(bytes, label) => {
                        let script = r#"set -eu
mkdir -p "$HOME/.local/bin"
TMP="$HOME/.local/bin/.tokenpulse.new.$$"
cat > "$TMP"
chmod 0755 "$TMP"
mv -f "$TMP" "$HOME/.local/bin/tokenpulse"
ln -sf tokenpulse "$HOME/.local/bin/doramonitor"
"$HOME/.local/bin/tokenpulse" --version
"#;
                        (bytes, label, script)
                    }
                };

                let size_mb = bytes.len() / 1024 / 1024;
                tracker.set_step(
                    "install_binary",
                    "running",
                    format!("正在通过 SSH 推送 {label}（~{size_mb} MB）并解压到 ~/.local/bin…"),
                );
                match run_ssh_command(
                    &active_conn,
                    install_script,
                    Some(&bytes),
                    SSH_UPLOAD_TIMEOUT,
                )
                .await
                {
                    Ok(res) if res.success => {
                        let ver_line = res.stdout.lines().last().unwrap_or("tokenpulse").trim();
                        tracker.set_step(
                            "install_binary",
                            "done",
                            format!("已免 sudo 安装至 ~/.local/bin/tokenpulse（{ver_line}）"),
                        );
                    }
                    Ok(res) => {
                        tracker.push_log(res.stderr.clone());
                        tracker.finish_err(
                            "install_binary",
                            format!("远端安装失败：{}", res.stderr.trim()),
                        );
                        return;
                    }
                    Err(err) => {
                        tracker.push_log(format!("{err:#}"));
                        tracker.finish_err("install_binary", format!("{err:#}"));
                        return;
                    }
                }
            }
            Err(local_err) => {
                let local_reason = format!("{local_err:#}");
                tracker.push_log(format!("本机下载失败：{local_reason}"));
                if !req.local_package_path.trim().is_empty() {
                    tracker.finish_err("install_binary", local_reason);
                    return;
                }

                // VS Code Remote-SSH dual-side fallback: download directly on the remote Linux host
                // (prefers distro-agnostic `.tar.gz`, falling back to `.deb` for older releases).
                let tar_arch = deb_arch_to_tar_arch(deb_arch);
                let remote_tar_asset = format!("tokenpulse-{local_ver}-linux-{tar_arch}.tar.gz");
                let remote_tar_url =
                    format!("{RELEASE_DOWNLOAD_BASE}/v{local_ver}/{remote_tar_asset}");
                let remote_deb_asset = format!("tokenpulse_{local_ver}_{deb_arch}-headless.deb");
                let remote_deb_url =
                    format!("{RELEASE_DOWNLOAD_BASE}/v{local_ver}/{remote_deb_asset}");
                tracker.push_log(format!(
                    "本机下载未成功，改由远端主机直接从 GitHub 拉取通用包：{remote_tar_url}"
                ));
                tracker.set_step(
                    "install_binary",
                    "running",
                    format!("本机下载受限，正在由远端主机直接拉取 {remote_tar_asset}…"),
                );
                let remote_dl_script = format!(
                    r#"set -eu
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
TAR_URL="{remote_tar_url}"
DEB_URL="{remote_deb_url}"
mkdir -p "$TMP/out" "$HOME/.local/bin"
dl() {{
  if command -v curl >/dev/null 2>&1; then
    curl -fSL --retry 2 --retry-delay 2 --connect-timeout 15 --max-time 180 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=20 -O "$2" "$1"
  else
    echo "remote host has neither curl nor wget" >&2
    return 1
  fi
}}
if dl "$TAR_URL" "$TMP/pkg.tar.gz"; then
  tar -xzf "$TMP/pkg.tar.gz" -C "$TMP/out"
  BIN="$(find "$TMP/out" -maxdepth 3 -type f -name tokenpulse | head -n 1)"
elif dl "$DEB_URL" "$TMP/pkg.deb"; then
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb -x "$TMP/pkg.deb" "$TMP/out"
  elif command -v bsdtar >/dev/null 2>&1; then
    bsdtar -xf "$TMP/pkg.deb" -C "$TMP"
    DATA_TAR="$(ls "$TMP"/data.tar.* 2>/dev/null | head -n 1)"
    [ -n "$DATA_TAR" ] || {{ echo "data.tar not found in deb" >&2; exit 1; }}
    bsdtar -xf "$DATA_TAR" -C "$TMP/out"
  else
    (cd "$TMP" && ar x pkg.deb)
    DATA_TAR="$(ls "$TMP"/data.tar.* 2>/dev/null | head -n 1)"
    [ -n "$DATA_TAR" ] || {{ echo "data.tar not found in deb" >&2; exit 1; }}
    tar -xf "$DATA_TAR" -C "$TMP/out"
  fi
  BIN="$TMP/out/usr/bin/tokenpulse"
else
  echo "remote download failed for both tarball and deb" >&2
  exit 1
fi
[ -n "${{BIN:-}}" ] && [ -f "$BIN" ] || {{ echo "tokenpulse binary missing in downloaded package" >&2; exit 1; }}
install -m 0755 "$BIN" "$HOME/.local/bin/.tokenpulse.new.$$"
mv -f "$HOME/.local/bin/.tokenpulse.new.$$" "$HOME/.local/bin/tokenpulse"
ln -sf tokenpulse "$HOME/.local/bin/doramonitor"
"$HOME/.local/bin/tokenpulse" --version
"#
                );

                match run_ssh_command(&active_conn, &remote_dl_script, None, SSH_UPLOAD_TIMEOUT)
                    .await
                {
                    Ok(res) if res.success => {
                        let ver_line = res.stdout.lines().last().unwrap_or("tokenpulse").trim();
                        tracker.set_step(
                            "install_binary",
                            "done",
                            format!("已由远端直接下载并免 sudo 安装（{ver_line}）"),
                        );
                    }
                    Ok(res) => {
                        let remote_err = res.stderr.trim();
                        tracker.push_log(format!("远端直接下载亦失败：{remote_err}"));
                        tracker.finish_err(
                            "install_binary",
                            format!(
                                "本机与远端均未能下载安装包（本机：{local_reason}；远端：{remote_err}）。可在高级选项中指定本地 .deb 文件路径离线部署。"
                            ),
                        );
                        return;
                    }
                    Err(err) => {
                        tracker.push_log(format!("远端下载执行异常：{err:#}"));
                        tracker.finish_err(
                            "install_binary",
                            format!(
                                "本机下载失败（{local_reason}），远端直拉亦失败（{err:#}）。可在高级选项中指定本地 .deb 文件路径离线部署。"
                            ),
                        );
                        return;
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Step 3: Generate random token & merge remote app-settings.json via stdin
    // ------------------------------------------------------------------
    tracker.set_step(
        "configure_remote",
        "running",
        "正在生成随机访问令牌并写入远端配置…",
    );
    let mut raw_token = [0_u8; 32];
    if SystemRandom::new().fill(&mut raw_token).is_err() {
        tracker.finish_err(
            "configure_remote",
            "系统随机数生成器不可用，无法生成访问令牌",
        );
        return;
    }
    let token = hex::encode(raw_token);
    let remote_bind_host = if is_tunnel { "127.0.0.1" } else { "0.0.0.0" };
    let direct_base_url = if is_tunnel {
        String::new()
    } else if !req.direct_url.trim().is_empty() {
        normalize_http_url(&req.direct_url)
    } else {
        format!("http://{host}:{remote_port}")
    };

    let cfg_payload = json!({
        "deviceName": device,
        "bindHost": remote_bind_host,
        "port": remote_port,
        "advertiseUrl": direct_base_url,
        "token": token,
    });
    let cfg_bytes = match serde_json::to_vec(&cfg_payload) {
        Ok(b) => b,
        Err(err) => {
            tracker.finish_err("configure_remote", format!("序列化配置失败：{err}"));
            return;
        }
    };

    let config_script = if probe.has_python3 {
        // Single `python3 -c` invocation: avoids both `<<'PY'` stdin collision and
        // dash `$(...)` nested-quote quirks, while keeping secrets strictly on SSH stdin.
        r#"set -eu
BIN="$HOME/.local/bin/tokenpulse"
[ -x "$BIN" ] || BIN="$(command -v tokenpulse)"
python3 -c 'import json, os, subprocess, sys
bin_path = sys.argv[1]
try:
    out = subprocess.check_output([bin_path, "tools"], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    data_dir = json.loads(out.decode("utf-8", "ignore")).get("dataDir") or os.path.expanduser("~/.tokenpulse")
except Exception:
    data_dir = os.path.expanduser("~/.tokenpulse")
os.makedirs(data_dir, exist_ok=True)
path = os.path.join(data_dir, "app-settings.json")
patch = json.loads(sys.stdin.read())
data = {}
if os.path.isfile(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
sync = data.get("sync")
if not isinstance(sync, dict):
    sync = {}
if not sync.get("deviceName"):
    sync["deviceName"] = patch["deviceName"]
sn = sync.get("sessionNode")
if not isinstance(sn, dict):
    sn = {}
sn["enabled"] = True
sn["allowRemoteRead"] = True
sn["bindHost"] = patch["bindHost"]
sn["port"] = int(patch["port"])
sn["advertiseUrl"] = patch["advertiseUrl"]
sn["token"] = patch["token"]
sync["sessionNode"] = sn
data["sync"] = sync
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
print("DATA_DIR=" + data_dir)
' "$BIN"
"#
    } else {
        r#"set -eu
DATA_DIR="$HOME/.tokenpulse"
[ -d "$HOME/.doramonitor-rewrite" ] && [ ! -d "$DATA_DIR" ] && DATA_DIR="$HOME/.doramonitor-rewrite"
mkdir -p "$DATA_DIR"
PATCH="$(cat)"
cat > "$DATA_DIR/app-settings.json.tmp" <<EOF
{"sync":{"sessionNode":{"enabled":true,"allowRemoteRead":true,"bindHost":"__BIND__","port":__PORT__,"advertiseUrl":"__ADV__","token":"__TOK__"}}}
EOF
echo "python3_missing" >&2
exit 1
"#
    };

    if !probe.has_python3 {
        tracker.finish_err(
            "configure_remote",
            "远端未检测到 python3，无法安全合并 app-settings.json（请先在远端安装 python3）。",
        );
        return;
    }

    match run_ssh_command(
        &active_conn,
        config_script,
        Some(&cfg_bytes),
        SSH_CMD_TIMEOUT,
    )
    .await
    {
        Ok(res) if res.success => {
            let remote_data_dir = res
                .stdout
                .lines()
                .find_map(|l| l.strip_prefix("DATA_DIR="))
                .unwrap_or("~/.tokenpulse");
            tracker.set_step(
                "configure_remote",
                "done",
                format!("已写入只读节点配置（{remote_bind_host}:{remote_port}，数据目录 {remote_data_dir}）"),
            );
        }
        Ok(res) => {
            tracker.push_log(res.stderr.clone());
            tracker.finish_err(
                "configure_remote",
                format!("写入远端配置失败：{}", res.stderr.trim()),
            );
            return;
        }
        Err(err) => {
            tracker.finish_err("configure_remote", format!("{err}"));
            return;
        }
    }

    // ------------------------------------------------------------------
    // Step 4: Start or restart remote background service
    // ------------------------------------------------------------------
    tracker.set_step(
        "start_service",
        "running",
        "正在启动远程 TokenPulse 后台服务…",
    );
    let start_script = format!(
        r#"set -eu
BIN="$HOME/.local/bin/tokenpulse"
[ -x "$BIN" ] || BIN="$(command -v tokenpulse)"
if systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/tokenpulse-web.service" <<EOF
[Unit]
Description=TokenPulse local AI usage & quota dashboard (Web UI)
After=network.target

[Service]
Type=simple
ExecStart=$BIN web --port {web_port} --no-open
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user stop tokenpulse-web.service >/dev/null 2>&1 || true
  "$BIN" stop >/dev/null 2>&1 || true
  pkill -f 'tokenpulse web' >/dev/null 2>&1 || true
  sleep 0.5
  systemctl --user enable tokenpulse-web.service >/dev/null 2>&1 || true
  systemctl --user restart tokenpulse-web.service
  MODE="systemd"
else
  "$BIN" stop >/dev/null 2>&1 || true
  pkill -f 'tokenpulse web' >/dev/null 2>&1 || true
  sleep 0.4
  "$BIN" web --port {web_port} --no-open -d >/dev/null
  MODE="daemon"
fi
for i in 1 2 3 4 5 6 7 8 9 10; do
  if "$BIN" status 2>/dev/null | grep -Eq '"running"[[:space:]]*:[[:space:]]*true'; then
    printf 'STARTED=%s\n' "$MODE"
    exit 0
  fi
  sleep 0.5
done
printf 'STARTED=%s\n' "$MODE"
"#
    );

    match run_ssh_command(&active_conn, &start_script, None, SSH_CMD_TIMEOUT).await {
        Ok(res) if res.success => {
            let started_mode = res
                .stdout
                .lines()
                .find_map(|l| l.strip_prefix("STARTED="))
                .unwrap_or("daemon");
            tracker.set_step(
                "start_service",
                "done",
                format!(
                    "远程服务已启动（{}，Web :{web_port} / RemoteNode :{remote_port}）",
                    if started_mode == "systemd" {
                        "systemd --user 托管"
                    } else {
                        "后台守护进程"
                    }
                ),
            );
        }
        Ok(res) => {
            tracker.push_log(res.stderr.clone());
            tracker.finish_err(
                "start_service",
                format!("启动远端服务失败：{}", res.stderr.trim()),
            );
            return;
        }
        Err(err) => {
            tracker.finish_err("start_service", format!("{err}"));
            return;
        }
    }

    // ------------------------------------------------------------------
    // Step 5: Save paired peer locally, spin up tunnel if needed, and verify
    // ------------------------------------------------------------------
    tracker.set_step(
        "pair_and_verify",
        "running",
        "正在保存本机对端配置并测试连通性…",
    );
    let ssh_target_cfg = SshTunnelConfig {
        host: host.clone(),
        port: req.ssh_port,
        user: user.clone(),
        identity_file: identity_file.clone(),
        remote_port,
    };
    let peer_entry = SessionPeerEntry {
        device: device.clone(),
        base_url: if is_tunnel {
            format!("ssh-tunnel://{host}:{remote_port}")
        } else {
            direct_base_url.clone()
        },
        token: token.clone(),
        ssh_tunnel: is_tunnel.then(|| ssh_target_cfg.clone()),
        ssh_target: Some(ssh_target_cfg),
    };

    let save_res = AppSettings::update_in_dir(&data_dir, |app| {
        app.sync.session_peers.retain(|p| p.device != device);
        app.sync.session_peers.push(peer_entry.clone());
        Ok(())
    });
    if let Err(err) = save_res {
        tracker.finish_err("pair_and_verify", format!("保存本机对端配置失败：{err}"));
        return;
    }

    remote_node.sync_tunnels();
    if is_tunnel {
        tracker.set_step("pair_and_verify", "running", "正在建立本机 SSH 加密隧道…");
        let ready = remote_node
            .wait_tunnel_ready(&device, Duration::from_secs(10))
            .await;
        if !ready {
            tracker.finish_err(
                "pair_and_verify",
                "远端服务已安装并启动，但本机建立 SSH 隧道超时。请确认本机可直接免密执行 `ssh -o BatchMode=yes` 连接目标主机。",
            );
            return;
        }
    }

    // Give RemoteNode a tiny moment if it just started, then probe /api/remote/sessions?limit=1.
    let mut last_probe_err = String::new();
    for attempt in 0..4 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
        match remote_node.probe_peer_sessions(&device).await {
            Ok(total) => {
                let _ = remote_node.sync_peer_summary_by_name(&device).await;
                tracker.set_step(
                    "pair_and_verify",
                    "done",
                    format!(
                        "配对并连通成功（{} · 远端共 {total} 个会话，已汇入总览与洞察）",
                        if is_tunnel {
                            "内置 SSH 隧道"
                        } else {
                            "直连模式"
                        }
                    ),
                );
                tracker.finish_ok();
                return;
            }
            Err(err) => {
                last_probe_err = err;
            }
        }
    }

    let hint = if is_tunnel {
        format!(
            "远端服务已启动，但经 SSH 隧道探测失败（{last_probe_err}）。请在下方列表点击「测试连接」重试。"
        )
    } else {
        format!(
            "远端服务已安装并启动，但本机直连 {direct_base_url} 失败（{last_probe_err}）。若服务器防火墙未放行 {remote_port} 端口，建议改选「内置 SSH 隧道」模式重新连接！"
        )
    };
    tracker.finish_err("pair_and_verify", hint);
}

fn normalize_http_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    }
}

pub async fn provision_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ProvisionRequest>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    if req.device.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_device_name" })),
        )
            .into_response();
    }
    if let Err(err) = validate_ssh_target(&req.ssh_host, &req.ssh_user, &req.identity_file) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    if req.ssh_port == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "SSH 端口必须为 1 ~ 65535" })),
        )
            .into_response();
    }
    if !req.direct_url.trim().is_empty() {
        let norm = normalize_http_url(&req.direct_url);
        if reqwest::Url::parse(&norm).is_err() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_peer_url" })),
            )
                .into_response();
        }
    }

    let mode = if req.mode.eq_ignore_ascii_case("tunnel") {
        "tunnel"
    } else {
        "direct"
    };
    let tracker = state.remote_node.provision_tracker();
    let initial = match tracker.begin(req.device.trim(), mode) {
        Ok(st) => st,
        Err(code) => {
            return (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response();
        }
    };

    let data_dir = state.usage.snapshot().data_dir;
    let remote_node = Arc::clone(&state.remote_node);
    tokio::spawn(execute_provision_job(req, data_dir, remote_node, tracker));

    (StatusCode::ACCEPTED, Json(initial)).into_response()
}

pub async fn provision_status_get(State(state): State<Arc<AppState>>) -> Response {
    Json(state.remote_node.provision_tracker().snapshot()).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeWslRequest {
    pub device: String,
    #[serde(default)]
    pub distro: Option<String>,
}

/// Upgrade an already-paired local WSL peer directly via `wsl.exe` (zero SSH, zero sudo,
/// preserves existing remote token & configuration, tracks live progress in `ProvisionTracker`).
pub async fn upgrade_wsl_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpgradeWslRequest>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    if !cfg!(target_os = "windows") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "当前仅 Windows 平台支持本地 WSL 直接升级" })),
        )
            .into_response();
    }
    let device = req.device.trim().to_owned();
    if device.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_device_name" })),
        )
            .into_response();
    }
    let data_dir = state.usage.snapshot().data_dir;
    let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
    let Some(peer) = app
        .sync
        .session_peers
        .iter()
        .find(|p| p.device == device)
        .cloned()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "peer_not_configured" })),
        )
            .into_response();
    };

    let distro = req
        .distro
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            crate::usage_paths::probe_wsl_distros(&[])
                .into_iter()
                .find(|d| d.reachable)
                .map(|d| d.name)
        });
    let Some(distro) = distro else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "未检测到可用的本地 WSL 发行版" })),
        )
            .into_response();
    };
    if distro.contains("..") || distro.contains('/') || distro.contains('\\') {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_wsl_distro" })),
        )
            .into_response();
    }

    let tracker = state.remote_node.provision_tracker();
    let initial = match tracker.begin(&device, "wsl") {
        Ok(st) => st,
        Err(code) => {
            return (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response();
        }
    };

    let remote_node = Arc::clone(&state.remote_node);
    tokio::spawn(execute_wsl_upgrade_job(
        device,
        distro,
        peer,
        data_dir,
        remote_node,
        tracker,
    ));

    (StatusCode::ACCEPTED, Json(initial)).into_response()
}

#[cfg(target_os = "windows")]
async fn run_wsl_sh(
    distro: &str,
    script: &str,
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
) -> Result<(i32, String, String)> {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["-d", distro, "--", "sh", "-eu", "-c", script])
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().context("无法启动 wsl.exe")?;
    if let Some(bytes) = stdin_bytes {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(bytes)
                .await
                .context("向 WSL 管道写入安装包失败")?;
            let _ = stdin.shutdown().await;
        }
    }
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| anyhow!("WSL 命令执行超时"))?
        .context("等待 WSL 命令退出失败")?;
    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((code, stdout, stderr))
}

#[cfg(not(target_os = "windows"))]
#[allow(clippy::unused_async)]
async fn run_wsl_sh(
    _distro: &str,
    _script: &str,
    _stdin_bytes: Option<&[u8]>,
    _timeout: Duration,
) -> Result<(i32, String, String)> {
    bail!("当前平台不支持 wsl.exe")
}

#[allow(clippy::too_many_lines)]
async fn execute_wsl_upgrade_job(
    device: String,
    distro: String,
    peer: SessionPeerEntry,
    data_dir: PathBuf,
    remote_node: Arc<RemoteNodeService>,
    tracker: Arc<ProvisionTracker>,
) {
    // Step 1: Probe WSL architecture & systemd
    tracker.set_step(
        "ssh_probe",
        "running",
        format!("正在探测本地 WSL（{distro}）…"),
    );
    let probe_script = "echo ARCH=$(uname -m); if systemctl --user show-environment >/dev/null 2>&1; then echo SYSTEMD=yes; else echo SYSTEMD=no; fi; if [ -x \"$HOME/.local/bin/tokenpulse\" ]; then echo BIN=$HOME/.local/bin/tokenpulse; elif command -v tokenpulse >/dev/null 2>&1; then echo BIN=$(command -v tokenpulse); fi";
    let (code, stdout, stderr) =
        match run_wsl_sh(&distro, probe_script, None, SSH_CMD_TIMEOUT).await {
            Ok(res) => res,
            Err(err) => {
                tracker.finish_err("ssh_probe", format!("探测 WSL 失败：{err}"));
                return;
            }
        };
    if code != 0 {
        tracker.finish_err(
            "ssh_probe",
            format!("无法进入 WSL 发行版 {distro}：{}", stderr.trim()),
        );
        return;
    }
    let mut arch = "x86_64".to_owned();
    let mut has_systemd = false;
    for line in stdout.lines() {
        if let Some(v) = line.strip_prefix("ARCH=") {
            v.trim().clone_into(&mut arch);
        } else if let Some(v) = line.strip_prefix("SYSTEMD=") {
            has_systemd = v.trim() == "yes";
        }
    }
    let deb_arch = match arch.as_str() {
        "x86_64" | "amd64" => "amd64",
        "aarch64" | "arm64" => "arm64",
        other => {
            tracker.finish_err("ssh_probe", format!("暂不支持的 WSL 架构：{other}"));
            return;
        }
    };
    tracker.set_step(
        "ssh_probe",
        "done",
        format!(
            "WSL {distro} ({arch}) · {}",
            if has_systemd {
                "systemd --user"
            } else {
                "后台守护"
            }
        ),
    );

    // Step 2: Obtain package locally & stream into WSL for atomic binary replacement
    tracker.set_step(
        "install_binary",
        "running",
        format!(
            "正在准备 v{} Linux 服务端并写入 WSL…",
            env!("CARGO_PKG_VERSION")
        ),
    );
    let payload = match load_or_download_package(&data_dir, deb_arch, "", &tracker).await {
        Ok(p) => p,
        Err(err) => {
            tracker.finish_err("install_binary", format!("{err}"));
            return;
        }
    };
    let (pkg_bytes, install_script, pkg_label) = match payload {
        PackagePayload::TarGz(bytes, label) => (
            bytes,
            "mkdir -p \"$HOME/.local/bin\"; TMP=$(mktemp -d); trap 'rm -rf \"$TMP\"' EXIT; cat > \"$TMP/pkg.tar.gz\"; tar -xzf \"$TMP/pkg.tar.gz\" -C \"$TMP\"; SRC=$(find \"$TMP\" -maxdepth 3 -type f -name tokenpulse | head -n 1); [ -n \"$SRC\" ] && [ -f \"$SRC\" ]; cp \"$SRC\" \"$HOME/.local/bin/.tokenpulse.new.$$\"; chmod +x \"$HOME/.local/bin/.tokenpulse.new.$$\"; mv -f \"$HOME/.local/bin/.tokenpulse.new.$$\" \"$HOME/.local/bin/tokenpulse\"; \"$HOME/.local/bin/tokenpulse\" --version",
            label,
        ),
        PackagePayload::Deb(bytes, label) => (
            bytes,
            "mkdir -p \"$HOME/.local/bin\"; TMP=$(mktemp -d); trap 'rm -rf \"$TMP\"' EXIT; cat > \"$TMP/pkg.deb\"; dpkg-deb -x \"$TMP/pkg.deb\" \"$TMP/out\"; cp \"$TMP/out/usr/bin/tokenpulse\" \"$HOME/.local/bin/.tokenpulse.new.$$\"; chmod +x \"$HOME/.local/bin/.tokenpulse.new.$$\"; mv -f \"$HOME/.local/bin/.tokenpulse.new.$$\" \"$HOME/.local/bin/tokenpulse\"; \"$HOME/.local/bin/tokenpulse\" --version",
            label,
        ),
        PackagePayload::RawBinary(bytes, label) => (
            bytes,
            "mkdir -p \"$HOME/.local/bin\"; cat > \"$HOME/.local/bin/.tokenpulse.new.$$\"; chmod +x \"$HOME/.local/bin/.tokenpulse.new.$$\"; mv -f \"$HOME/.local/bin/.tokenpulse.new.$$\" \"$HOME/.local/bin/tokenpulse\"; \"$HOME/.local/bin/tokenpulse\" --version",
            label,
        ),
    };
    tracker.push_log(format!("正在经 WSL 管道推送并热替换二进制（{pkg_label}）…"));
    let (code, stdout, stderr) = match run_wsl_sh(
        &distro,
        install_script,
        Some(&pkg_bytes),
        SSH_UPLOAD_TIMEOUT,
    )
    .await
    {
        Ok(res) => res,
        Err(err) => {
            tracker.finish_err("install_binary", format!("写入 WSL 二进制失败：{err}"));
            return;
        }
    };
    if code != 0 {
        tracker.finish_err(
            "install_binary",
            format!("WSL 解压替换失败：{}", stderr.trim()),
        );
        return;
    }
    let installed_ver = stdout.lines().last().unwrap_or("").trim().to_owned();
    tracker.set_step(
        "install_binary",
        "done",
        format!("已免 sudo 热替换 ~/.local/bin/tokenpulse（{installed_ver}）"),
    );

    // Step 3: Preserve existing remote config & pairing token
    tracker.set_step("configure_remote", "skipped", "保留现有 WSL 节点配置与令牌");

    // Step 4: Restart WSL service
    tracker.set_step("start_service", "running", "正在重启 WSL 后台服务…");
    let restart_script = if has_systemd {
        "if systemctl --user list-unit-files tokenpulse-web.service 2>/dev/null | grep -q tokenpulse-web; then systemctl --user stop tokenpulse-web.service >/dev/null 2>&1 || true; \"$HOME/.local/bin/tokenpulse\" stop >/dev/null 2>&1 || true; pkill -f 'tokenpulse web' >/dev/null 2>&1 || true; sleep 0.5; systemctl --user restart tokenpulse-web.service; else \"$HOME/.local/bin/tokenpulse\" stop >/dev/null 2>&1 || true; pkill -f 'tokenpulse web' >/dev/null 2>&1 || true; sleep 0.4; nohup \"$HOME/.local/bin/tokenpulse\" web -d --no-open >/dev/null 2>&1 </dev/null & fi"
    } else {
        "\"$HOME/.local/bin/tokenpulse\" stop >/dev/null 2>&1 || true; pkill -f 'tokenpulse web' >/dev/null 2>&1 || true; sleep 0.4; nohup \"$HOME/.local/bin/tokenpulse\" web -d --no-open >/dev/null 2>&1 </dev/null &"
    };
    let (code, _out, stderr) =
        match run_wsl_sh(&distro, restart_script, None, SSH_CMD_TIMEOUT).await {
            Ok(res) => res,
            Err(err) => {
                tracker.finish_err("start_service", format!("重启 WSL 服务失败：{err}"));
                return;
            }
        };
    if code != 0 {
        tracker.finish_err(
            "start_service",
            format!("重启 WSL 服务失败：{}", stderr.trim()),
        );
        return;
    }
    tracker.set_step("start_service", "done", "WSL 后台服务已重启");

    // Step 5: Wait & verify new version + refresh summary
    tracker.set_step(
        "pair_and_verify",
        "running",
        "正在校验 WSL 新版本并恢复同步…",
    );
    let mut verified_ok = false;
    for _ in 0..8 {
        tokio::time::sleep(Duration::from_millis(750)).await;
        if remote_node.probe_peer_sessions(&device).await.is_ok() {
            verified_ok = true;
            break;
        }
    }
    let _ = remote_node.sync_peer_summary_by_name(&device).await;
    if verified_ok {
        tracker.set_step(
            "pair_and_verify",
            "done",
            "WSL 新版本连通性与摘要同步已就绪",
        );
        tracker.finish_ok();
    } else {
        tracker.finish_err(
            "pair_and_verify",
            format!(
                "WSL 服务已重启，但暂未连上 {}，请稍后点击「测试连接」复核",
                peer.base_url
            ),
        );
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallSshKeyRequest {
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    pub password: String,
    #[serde(default)]
    pub identity_file: String,
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallSshKeyResponse {
    pub ok: bool,
    pub key_path: String,
    pub created_new_key: bool,
    pub already_present: bool,
    pub verified_passwordless: bool,
    pub message: String,
}

/// Authenticate once via ephemeral `SSH_ASKPASS` password, ensure a local SSH keypair exists,
/// install the public key into remote `~/.ssh/authorized_keys`, and verify passwordless login.
pub async fn install_ssh_key_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<InstallSshKeyRequest>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let host = req.host.trim();
    let user = req.user.trim();
    let identity = normalize_identity_file(&req.identity_file);
    if let Err(err) = validate_ssh_target(host, user, &identity) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    if req.port == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "SSH 端口必须为 1 ~ 65535" })),
        )
            .into_response();
    }
    if req.password.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "请输入 SSH 临时密码（仅本次配置公钥使用，不会保存）" })),
        )
            .into_response();
    }

    let askpass = match AskPassGuard::create(&req.password) {
        Ok(g) => g,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    };

    match install_local_pubkey_remote(
        host,
        req.port,
        user,
        (!identity.is_empty()).then_some(identity.as_str()),
        &askpass,
    )
    .await
    {
        Ok(outcome) => {
            let message = if outcome.verified_passwordless {
                if outcome.created_new_key {
                    format!(
                        "已自动生成本机密钥（{}），写入远端 authorized_keys 并验证免密登录通过！",
                        outcome.key_path
                    )
                } else if outcome.already_present {
                    format!(
                        "本机公钥已在远端列表中，已使用 {} 验证免密登录通过！",
                        outcome.key_path
                    )
                } else {
                    format!(
                        "已将本机公钥写入远端 authorized_keys，并使用 {} 验证免密登录通过！",
                        outcome.key_path
                    )
                }
            } else {
                format!(
                    "已将公钥写入远端 ~/.ssh/authorized_keys，但免密验证未通过：{}。请确认远端 sshd 已启用 PubkeyAuthentication 且主目录权限不大于 755。",
                    outcome
                        .verify_error
                        .unwrap_or_else(|| "Permission denied".to_owned())
                )
            };
            Json(InstallSshKeyResponse {
                ok: outcome.verified_passwordless,
                key_path: outcome.key_path,
                created_new_key: outcome.created_new_key,
                already_present: outcome.already_present,
                verified_passwordless: outcome.verified_passwordless,
                message,
            })
            .into_response()
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ssh_targets_against_flag_injection() {
        assert!(validate_ssh_target("192.168.1.20", "ubuntu", "").is_ok());
        assert!(validate_ssh_target("my-dev-box", "", "/home/u/.ssh/id_ed25519").is_ok());
        assert!(validate_ssh_target("-oProxyCommand=evil", "ubuntu", "").is_err());
        assert!(validate_ssh_target("host;rm -rf /", "ubuntu", "").is_err());
        assert!(validate_ssh_target("10.0.0.1", "-baduser", "").is_err());
        assert!(validate_ssh_target("", "ubuntu", "").is_err());
    }

    #[test]
    fn parses_probe_output_and_maps_arch() {
        let sample = "OS=Linux\nARCH=x86_64\nHOME_DIR=/home/dev\nHOSTNAME=gpu-01\nEXISTING_VER=tokenpulse 2.8.0\nHAS_SYSTEMD=1\nHAS_DPKG_DEB=1\nHAS_AR=1\nHAS_PYTHON3=1\n";
        let info = parse_probe_output(sample);
        assert_eq!(info.os, "Linux");
        assert_eq!(info.arch, "x86_64");
        assert_eq!(info.hostname, "gpu-01");
        assert_eq!(info.existing_ver, "tokenpulse 2.8.0");
        assert!(info.has_systemd);
        assert!(info.has_dpkg_deb);
        assert!(info.has_python3);
        assert_eq!(map_linux_deb_arch(&info.os, &info.arch).unwrap(), "amd64");
        assert_eq!(map_linux_deb_arch("Linux", "aarch64").unwrap(), "arm64");
        assert!(map_linux_deb_arch("Darwin", "arm64").is_err());
    }

    #[test]
    fn ssh_tunnel_config_preserves_legacy_peer_json_compat() {
        let legacy = r#"{"device":"wsl","baseUrl":"http://127.0.0.1:3849","token":"abc"}"#;
        let parsed: SessionPeerEntry = serde_json::from_str(legacy).expect("parse legacy peer");
        assert_eq!(parsed.device, "wsl");
        assert!(parsed.ssh_tunnel.is_none());

        let with_tunnel = SessionPeerEntry {
            device: "cloud".to_owned(),
            base_url: "ssh-tunnel://10.0.0.5:3849".to_owned(),
            token: "tok".to_owned(),
            ssh_tunnel: Some(SshTunnelConfig {
                host: "10.0.0.5".to_owned(),
                port: 2222,
                user: "ubuntu".to_owned(),
                identity_file: String::new(),
                remote_port: 3849,
            }),
            ssh_target: None,
        };
        let encoded = serde_json::to_string(&with_tunnel).expect("encode");
        let roundtrip: SessionPeerEntry = serde_json::from_str(&encoded).expect("decode");
        assert_eq!(roundtrip.ssh_tunnel, with_tunnel.ssh_tunnel);
    }

    #[test]
    fn friendly_error_explains_pub_key_format_mistake() {
        let stderr = "Load key \"C:\\\\Users\\\\dora/.ssh/id_ed25519.pub\": invalid format\ndora@192.168.3.175: Permission denied (publickey,password).";
        let msg = friendly_ssh_error(stderr, false);
        assert!(msg.contains(".pub"));
        assert!(msg.contains("私钥"));
    }

    #[test]
    fn wraps_posix_sh_safely_for_fish_and_non_posix_shells() {
        let wrapped = wrap_posix_sh("VER=\"\"\necho hi");
        assert!(wrapped.starts_with("sh -c 'eval \"$(printf %s "));
        assert!(wrapped.ends_with(" | base64 -d)\"'"));
        // Inside the outer single quotes there must be no single quotes or backslashes (fish-safe).
        let inner = wrapped
            .strip_prefix("sh -c '")
            .and_then(|s| s.strip_suffix('\''))
            .expect("single-quoted sh -c arg");
        assert!(!inner.contains('\''));
        assert!(!inner.contains('\\'));
    }
}
