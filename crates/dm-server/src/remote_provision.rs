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
use chrono::Utc;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::app_settings::{AppSettings, SessionPeerEntry, SshTunnelConfig};
use crate::remote_node::RemoteNodeService;
use crate::routes::AppState;

const SSH_CMD_TIMEOUT: Duration = Duration::from_secs(60);
const SSH_UPLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const GITHUB_RELEASES_LATEST: &str =
    "https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest";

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
                cmd.args(["-i", task_cfg.identity_file.trim()]);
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
            std::fs::write(&path, "@echo off\r\necho %TOKENPULSE_ASKPASS_SECRET%\r\n")
                .context("写入临时 askpass 脚本失败")?;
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
        cmd.args(["-o", "BatchMode=no"]);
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
    if !conn.identity_file.trim().is_empty() {
        cmd.args(["-i", conn.identity_file.trim()]);
    }
    cmd.args(["--", conn.host.trim(), remote_cmd])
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

async fn ensure_local_ssh_pubkey() -> Result<(PathBuf, String)> {
    let home = dirs::home_dir().context("无法确定本机用户主目录")?;
    let ssh_dir = home.join(".ssh");
    for candidate in ["id_ed25519.pub", "id_rsa.pub"] {
        let p = ssh_dir.join(candidate);
        if let Ok(text) = std::fs::read_to_string(&p) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Ok((p, trimmed.to_owned()));
            }
        }
    }
    std::fs::create_dir_all(&ssh_dir).context("创建本机 ~/.ssh 目录失败")?;
    let key_path = ssh_dir.join("id_ed25519");
    let mut cmd = Command::new("ssh-keygen");
    cmd.args(["-t", "ed25519", "-N", "", "-f"])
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
    let pub_path = ssh_dir.join("id_ed25519.pub");
    let text = std::fs::read_to_string(&pub_path).context("读取新生成的公钥失败")?;
    Ok((pub_path, text.trim().to_owned()))
}

enum PackagePayload {
    Deb(Vec<u8>, String),
    RawBinary(Vec<u8>, String),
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
        return if is_deb {
            Ok(PackagePayload::Deb(bytes, label))
        } else {
            Ok(PackagePayload::RawBinary(bytes, label))
        };
    }

    let version = env!("CARGO_PKG_VERSION");
    let cache_dir = data_dir.join("remote-dist");
    let _ = std::fs::create_dir_all(&cache_dir);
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

    tracker.push_log("本机未缓存 Linux 安装包，正在从 GitHub Releases 下载…");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .context("初始化下载 HTTP 客户端失败")?;

    let release: Value = client
        .get(GITHUB_RELEASES_LATEST)
        .header("User-Agent", format!("TokenPulse/{version}"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context(
            "无法连接 GitHub Releases API（若本机无外网，可在高级选项中指定本地 .deb 文件路径）",
        )?
        .error_for_status()
        .context("GitHub Releases API 返回异常状态")?
        .json()
        .await
        .context("解析 GitHub Releases 元数据失败")?;

    let assets = release
        .get("assets")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("GitHub Release 中未找到附件列表"))?;

    let headless_suffix = format!("_{deb_arch}-headless.deb");
    let desktop_suffix = format!("_{deb_arch}.deb");

    let chosen = assets
        .iter()
        .find(|a| {
            a.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| n.ends_with(&headless_suffix))
        })
        .or_else(|| {
            assets.iter().find(|a| {
                a.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| n.ends_with(&desktop_suffix))
            })
        })
        .ok_or_else(|| {
            anyhow!(
                "最新 GitHub Release 中未找到 {deb_arch} 架构的 Linux .deb 包；可在高级选项中指定本地安装包路径"
            )
        })?;

    let asset_name = chosen
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("tokenpulse.deb")
        .to_owned();
    let download_url = chosen
        .get("browser_download_url")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("Release 附件缺少下载地址"))?;

    tracker.push_log(format!("下载中：{asset_name}"));
    let bytes = client
        .get(download_url)
        .header("User-Agent", format!("TokenPulse/{version}"))
        .send()
        .await
        .context("下载 Linux 安装包失败")?
        .error_for_status()
        .context("下载 Linux 安装包返回异常状态")?
        .bytes()
        .await
        .context("读取安装包数据失败")?
        .to_vec();

    if !bytes.starts_with(b"!<arch>\n") || bytes.len() < 100_000 {
        bail!("下载的文件不是有效的 Debian .deb 归档");
    }

    let tmp_cache = cache_dir.join(format!(".{asset_name}.tmp"));
    if std::fs::write(&tmp_cache, &bytes).is_ok() {
        let _ = std::fs::rename(&tmp_cache, &cached_deb);
    }

    Ok(PackagePayload::Deb(bytes, asset_name))
}

fn friendly_ssh_error(stderr: &str, used_password: bool) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("permission denied") {
        if used_password {
            return "SSH 认证被拒绝（密码不正确，或目标服务器禁用了密码登录）。".to_owned();
        }
        return "SSH 免密认证失败（Permission denied）。请填写临时密码登录，或先配置本机公钥到目标主机。".to_owned();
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
    let identity_file = req.identity_file.trim().to_owned();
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

    let mut active_conn = SshConnParams {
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
command -v ar >/dev/null 2>&1 && printf 'HAS_AR=1\n' || printf 'HAS_AR=0\n'
command -v python3 >/dev/null 2>&1 && printf 'HAS_PYTHON3=1\n' || printf 'HAS_PYTHON3=0\n'
"#;

    let probe_res = match run_ssh_command(&active_conn, probe_script, None, SSH_CMD_TIMEOUT).await {
        Ok(res) if res.success => res,
        Ok(res) => {
            tracker.push_log(res.stderr.clone());
            tracker.finish_err(
                "ssh_probe",
                friendly_ssh_error(&res.stderr, askpass.is_some()),
            );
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
    if askpass.is_some() && (req.install_ssh_key || is_tunnel) {
        tracker.set_step(
            "ssh_probe",
            "running",
            "SSH 已连通，正在写入本机公钥以便后续免密…",
        );
        match ensure_local_ssh_pubkey().await {
            Ok((_path, pubkey)) => {
                let auth_script = r#"set -e
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"
KEY="$(cat)"
if ! grep -qxF "$KEY" "$HOME/.ssh/authorized_keys" 2>/dev/null; then
  printf '%s\n' "$KEY" >> "$HOME/.ssh/authorized_keys"
fi
"#;
                match run_ssh_command(
                    &active_conn,
                    auth_script,
                    Some(format!("{pubkey}\n").as_bytes()),
                    SSH_CMD_TIMEOUT,
                )
                .await
                {
                    Ok(r) if r.success => {
                        " · 已部署免密公钥".clone_into(&mut installed_pubkey_note);
                        // Switch subsequent commands to passwordless key auth if it works immediately.
                        let key_conn = SshConnParams {
                            askpass: None,
                            ..active_conn
                        };
                        if let Ok(test_r) =
                            run_ssh_command(&key_conn, "true", None, Duration::from_secs(10)).await
                        {
                            if test_r.success {
                                active_conn.askpass = None;
                            }
                        }
                    }
                    Ok(r) => {
                        tracker.push_log(format!("写入公钥失败：{}", r.stderr.trim()));
                        if is_tunnel {
                            tracker.finish_err(
                                "ssh_probe",
                                "隧道模式需要免密公钥，但写入远端 ~/.ssh/authorized_keys 失败。",
                            );
                            return;
                        }
                    }
                    Err(err) => {
                        tracker.push_log(format!("写入公钥异常：{err}"));
                        if is_tunnel {
                            tracker.finish_err(
                                "ssh_probe",
                                format!("隧道模式写入免密公钥失败：{err}"),
                            );
                            return;
                        }
                    }
                }
            }
            Err(err) => {
                if is_tunnel {
                    tracker
                        .finish_err("ssh_probe", format!("隧道模式准备本机 SSH 公钥失败：{err}"));
                    return;
                }
            }
        }
    }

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
        let payload =
            match load_or_download_package(&data_dir, deb_arch, &req.local_package_path, &tracker)
                .await
            {
                Ok(p) => p,
                Err(err) => {
                    tracker.finish_err("install_binary", format!("{err}"));
                    return;
                }
            };

        let (bytes, label, install_script) = match payload {
            PackagePayload::Deb(bytes, label) => {
                if !probe.has_dpkg_deb && !probe.has_ar {
                    tracker.finish_err(
                        "install_binary",
                        "远端既没有 dpkg-deb 也没有 ar 命令，无法解压 .deb 包；可在高级选项中直接提供 Linux tokenpulse-cli 二进制文件。",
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
else
  (cd "$TMP" && ar x pkg.deb)
  DATA_TAR="$(ls "$TMP"/data.tar.* 2>/dev/null | head -n 1)"
  [ -n "$DATA_TAR" ] || { echo "data.tar not found in deb" >&2; exit 1; }
  tar -xf "$DATA_TAR" -C "$TMP/out"
fi
BIN="$TMP/out/usr/bin/tokenpulse"
[ -f "$BIN" ] || { echo "usr/bin/tokenpulse missing in package" >&2; exit 1; }
install -m 0755 "$BIN" "$HOME/.local/bin/tokenpulse"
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
                tracker.finish_err("install_binary", format!("{err}"));
                return;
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
        r#"set -eu
BIN="$HOME/.local/bin/tokenpulse"
[ -x "$BIN" ] || BIN="$(command -v tokenpulse)"
DATA_DIR="$(python3 -c 'import json,subprocess,os,sys
try:
    out=subprocess.check_output([sys.argv[1],"tools"],stderr=subprocess.DEVNULL)
    d=json.loads(out.decode("utf-8","ignore")).get("dataDir")
    print(d if d else os.path.expanduser("~/.tokenpulse"))
except Exception:
    print(os.path.expanduser("~/.tokenpulse"))
' "$BIN")"
mkdir -p "$DATA_DIR"
python3 - "$DATA_DIR/app-settings.json" <<'PY'
import json, os, sys
path = sys.argv[1]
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
print("DATA_DIR=" + os.path.dirname(path))
PY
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
  systemctl --user enable tokenpulse-web.service >/dev/null 2>&1 || true
  systemctl --user restart tokenpulse-web.service
  MODE="systemd"
else
  "$BIN" stop >/dev/null 2>&1 || true
  "$BIN" web --port {web_port} --no-open -d >/dev/null
  MODE="daemon"
fi
for i in 1 2 3 4 5 6 7 8 9 10; do
  if "$BIN" status 2>/dev/null | grep -q '"running": true'; then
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
    let peer_entry = SessionPeerEntry {
        device: device.clone(),
        base_url: if is_tunnel {
            format!("ssh-tunnel://{host}:{remote_port}")
        } else {
            direct_base_url.clone()
        },
        token: token.clone(),
        ssh_tunnel: if is_tunnel {
            Some(SshTunnelConfig {
                host: host.clone(),
                port: req.ssh_port,
                user: user.clone(),
                identity_file: identity_file.clone(),
                remote_port,
            })
        } else {
            None
        },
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
                tracker.set_step(
                    "pair_and_verify",
                    "done",
                    format!(
                        "配对并连通成功（{} · 远端共 {total} 个会话）",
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
        };
        let encoded = serde_json::to_string(&with_tunnel).expect("encode");
        let roundtrip: SessionPeerEntry = serde_json::from_str(&encoded).expect("decode");
        assert_eq!(roundtrip.ssh_tunnel, with_tunnel.ssh_tunnel);
    }
}
