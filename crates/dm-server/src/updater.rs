//! In-app update detection, streaming download with mandatory SHA-256 verification,
//! and platform-aware self-update handoff (Windows NSIS silent upgrade + relaunch,
//! Linux user-space atomic binary replacement, and Linux system `.deb` download helper).

use std::cmp::Ordering;
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

#[cfg(any(target_os = "windows", target_os = "linux"))]
use anyhow::Context;
use anyhow::Result;
#[cfg(target_os = "linux")]
use anyhow::{anyhow, bail};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use serde::Serialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::http_download::{
    download_file_resilient, fetch_github_json_with_retry, fetch_text_with_retry,
    resolve_latest_tag_via_redirect, sha256_file,
};
use crate::routes::AppState;

const REPO_SLUG: &str = "DoraJasmine/TokenPulse";
const GITHUB_RELEASES_LATEST_API: &str =
    "https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest";
const ALLOWED_DOWNLOAD_PREFIX: &str =
    "https://github.com/DoraJasmine/TokenPulse/releases/download/";
const RELEASES_PAGE_URL: &str = "https://github.com/DoraJasmine/TokenPulse/releases";
const MAX_DOWNLOAD_BYTES: u64 = 128 * 1024 * 1024;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallStrategy {
    WindowsNsis,
    LinuxSelfReplace,
    DebManual,
    Manual,
}

impl InstallStrategy {
    const fn can_auto_update(self) -> bool {
        matches!(
            self,
            Self::WindowsNsis | Self::LinuxSelfReplace | Self::DebManual
        )
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionCheckResult {
    pub ok: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub has_update: bool,
    pub release_url: String,
    pub release_name: Option<String>,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub can_auto_update: bool,
    pub install_strategy: InstallStrategy,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub checked_at: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
struct ResolvedRelease {
    version: String,
    release_url: String,
    release_name: Option<String>,
    release_notes: Option<String>,
    published_at: Option<String>,
    strategy: InstallStrategy,
    asset_name: Option<String>,
    asset_url: Option<String>,
    asset_size: Option<u64>,
    expected_sha256: Option<String>,
    sha256sums_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateJobState {
    pub running: bool,
    pub stage: String,
    pub target_version: Option<String>,
    pub asset_name: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub message: String,
    pub manual_command: Option<String>,
    pub downloaded_path: Option<String>,
    pub error: Option<String>,
    pub updated_at: String,
}

impl Default for UpdateJobState {
    fn default() -> Self {
        Self {
            running: false,
            stage: "idle".to_owned(),
            target_version: None,
            asset_name: None,
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0,
            message: String::new(),
            manual_command: None,
            downloaded_path: None,
            error: None,
            updated_at: Utc::now().to_rfc3339(),
        }
    }
}

pub(crate) struct UpdateManager {
    state: Mutex<UpdateJobState>,
}

impl UpdateManager {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(UpdateJobState::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, UpdateJobState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(crate) fn snapshot(&self) -> UpdateJobState {
        self.lock().clone()
    }

    fn try_begin(&self) -> Result<UpdateJobState, &'static str> {
        let mut guard = self.lock();
        if guard.running {
            return Err("update_already_running");
        }
        *guard = UpdateJobState {
            running: true,
            stage: "checking".to_owned(),
            target_version: None,
            asset_name: None,
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0,
            message: "正在查询 GitHub 最新版本信息…".to_owned(),
            manual_command: None,
            downloaded_path: None,
            error: None,
            updated_at: Utc::now().to_rfc3339(),
        };
        Ok(guard.clone())
    }

    fn update(&self, f: impl FnOnce(&mut UpdateJobState)) {
        let mut guard = self.lock();
        f(&mut guard);
        guard.updated_at = Utc::now().to_rfc3339();
    }

    fn fail(&self, message: impl Into<String>) {
        let err = message.into();
        self.update(|s| {
            s.running = false;
            "error".clone_into(&mut s.stage);
            s.message.clone_from(&err);
            s.error = Some(err);
        });
    }
}

/// Compare two semantic version strings (`v2.8.1` vs `2.8.0`).
#[must_use]
pub fn is_newer_version(candidate: &str, current: &str) -> bool {
    if let (Some(a), Some(b)) = (parse_semver_core(candidate), parse_semver_core(current)) {
        a.cmp(&b) == Ordering::Greater
    } else {
        let a = candidate.trim().trim_start_matches('v');
        let b = current.trim().trim_start_matches('v');
        !a.is_empty() && a != b
    }
}

fn parse_semver_core(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    let core = cleaned.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn current_install_strategy() -> InstallStrategy {
    #[cfg(target_os = "windows")]
    {
        InstallStrategy::WindowsNsis
    }
    #[cfg(target_os = "linux")]
    {
        let exe = std::env::current_exe().ok();
        let in_system_dir = exe.as_deref().is_some_and(|p| {
            p.starts_with("/usr/") || p.starts_with("/opt/") || p.starts_with("/bin/")
        });
        let is_desktop = exe
            .as_deref()
            .and_then(Path::file_name)
            .and_then(|n| n.to_str())
            == Some("TokenPulse");
        if in_system_dir || is_desktop {
            InstallStrategy::DebManual
        } else {
            InstallStrategy::LinuxSelfReplace
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        InstallStrategy::Manual
    }
}

fn current_linux_deb_arch() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "x86_64" => Some("amd64"),
        "aarch64" => Some("arm64"),
        _ => None,
    }
}

fn current_linux_tar_arch() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "x86_64" => Some("x86_64"),
        "aarch64" => Some("aarch64"),
        _ => None,
    }
}

fn is_debian_like_linux() -> bool {
    cfg!(target_os = "linux") && Path::new("/etc/debian_version").exists()
}

fn is_appimage_linux() -> bool {
    cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
}

fn is_rpm_like_linux() -> bool {
    cfg!(target_os = "linux")
        && !is_debian_like_linux()
        && (Path::new("/etc/fedora-release").exists()
            || Path::new("/etc/redhat-release").exists()
            || Path::new("/etc/SuSE-release").exists()
            || Path::new("/usr/bin/rpm").exists())
}

fn parse_github_digest(asset: &Value) -> Option<String> {
    let raw = asset.get("digest").and_then(Value::as_str)?.trim();
    let hex_part = raw.strip_prefix("sha256:")?;
    (hex_part.len() == 64 && hex_part.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| hex_part.to_ascii_lowercase())
}

pub(crate) fn parse_sha256sums(text: &str, filename: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');
        if name == filename && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn pick_asset_for_strategy(
    assets: &[Value],
    strategy: InstallStrategy,
) -> Option<(String, String, Option<u64>, Option<String>)> {
    let find_by =
        |pred: &dyn Fn(&str) -> bool| -> Option<(String, String, Option<u64>, Option<String>)> {
            assets.iter().find_map(|a| {
                let name = a.get("name").and_then(Value::as_str)?;
                if !pred(name) {
                    return None;
                }
                let url = a.get("browser_download_url").and_then(Value::as_str)?;
                let size = a.get("size").and_then(Value::as_u64);
                let digest = parse_github_digest(a);
                Some((name.to_owned(), url.to_owned(), size, digest))
            })
        };

    match strategy {
        InstallStrategy::WindowsNsis => {
            find_by(&|n| n.ends_with("-x64-setup.exe") || n.ends_with("-setup.exe"))
        }
        InstallStrategy::LinuxSelfReplace => {
            let tar_arch = current_linux_tar_arch()?;
            let deb_arch = current_linux_deb_arch()?;
            let tar_headless = format!("-linux-{tar_arch}.tar.gz");
            let deb_headless = format!("_{deb_arch}-headless.deb");
            let deb_full = format!("_{deb_arch}.deb");
            find_by(&|n| n.ends_with(&tar_headless))
                .or_else(|| find_by(&|n| n.ends_with(&deb_headless)))
                .or_else(|| find_by(&|n| n.ends_with(&deb_full)))
        }
        InstallStrategy::DebManual => {
            let tar_arch = current_linux_tar_arch()?;
            let deb_arch = current_linux_deb_arch()?;
            let appimage = format!("-{tar_arch}.AppImage");
            let rpm_desktop = format!("-1.{tar_arch}.rpm");
            let tar_desktop = format!("-linux-{tar_arch}-desktop.tar.gz");
            let full = format!("_{deb_arch}.deb");
            let headless = format!("_{deb_arch}-headless.deb");
            if is_appimage_linux() {
                find_by(&|n| n.ends_with(&appimage))
                    .or_else(|| find_by(&|n| n.ends_with(&tar_desktop)))
            } else if is_debian_like_linux() {
                find_by(&|n| n.ends_with(&full) && !n.ends_with(&headless))
                    .or_else(|| find_by(&|n| n.ends_with(&appimage)))
                    .or_else(|| find_by(&|n| n.ends_with(&tar_desktop)))
                    .or_else(|| find_by(&|n| n.ends_with(&headless)))
            } else if is_rpm_like_linux() {
                find_by(&|n| n.ends_with(&rpm_desktop))
                    .or_else(|| find_by(&|n| n.ends_with(&appimage)))
                    .or_else(|| find_by(&|n| n.ends_with(&tar_desktop)))
            } else {
                find_by(&|n| n.ends_with(&appimage))
                    .or_else(|| find_by(&|n| n.ends_with(&tar_desktop)))
                    .or_else(|| find_by(&|n| n.ends_with(&full) && !n.ends_with(&headless)))
                    .or_else(|| find_by(&|n| n.ends_with(&headless)))
            }
        }
        InstallStrategy::Manual => None,
    }
}

fn deterministic_asset_name(version: &str, strategy: InstallStrategy) -> Option<String> {
    match strategy {
        InstallStrategy::WindowsNsis => Some(format!("TokenPulse-{version}-x64-setup.exe")),
        InstallStrategy::LinuxSelfReplace => {
            let arch = current_linux_tar_arch()?;
            Some(format!("tokenpulse-{version}-linux-{arch}.tar.gz"))
        }
        InstallStrategy::DebManual => {
            let tar_arch = current_linux_tar_arch()?;
            if is_appimage_linux() {
                Some(format!("TokenPulse-{version}-{tar_arch}.AppImage"))
            } else if is_debian_like_linux() {
                let arch = current_linux_deb_arch()?;
                Some(format!("tokenpulse_{version}_{arch}.deb"))
            } else if is_rpm_like_linux() {
                Some(format!("tokenpulse-{version}-1.{tar_arch}.rpm"))
            } else {
                Some(format!("TokenPulse-{version}-{tar_arch}.AppImage"))
            }
        }
        InstallStrategy::Manual => None,
    }
}

async fn fetch_latest_release(timeout: Duration) -> Result<ResolvedRelease> {
    let current = env!("CARGO_PKG_VERSION");
    let ua = format!("TokenPulse/{current}");
    let strategy = current_install_strategy();

    // Primary: GitHub Releases JSON API (provides rich release notes, sizes, and digests).
    if let Ok(body) = fetch_github_json_with_retry(GITHUB_RELEASES_LATEST_API, &ua, timeout).await {
        if let Some(version) = body
            .get("tag_name")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches(['v', 'V']).to_owned())
            .filter(|s| !s.is_empty())
        {
            let release_url = body
                .get("html_url")
                .and_then(Value::as_str)
                .unwrap_or(RELEASES_PAGE_URL)
                .to_owned();
            let release_name = body
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let release_notes = body
                .get("body")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| {
                    let mut out: String = s.chars().take(1800).collect();
                    if s.chars().count() > 1800 {
                        out.push_str("\n…");
                    }
                    out
                });
            let published_at = body
                .get("published_at")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);

            let assets = body
                .get("assets")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);

            let matched = pick_asset_for_strategy(assets, strategy);
            let sha256sums_url = assets.iter().find_map(|a| {
                let name = a.get("name").and_then(Value::as_str)?;
                (name == "SHA256SUMS.txt")
                    .then(|| a.get("browser_download_url").and_then(Value::as_str))
                    .flatten()
                    .map(ToOwned::to_owned)
            });

            let (asset_name, asset_url, asset_size, expected_sha256) = match matched {
                Some((n, u, s, d)) => (Some(n), Some(u), s, d),
                None => (None, None, None, None),
            };

            return Ok(ResolvedRelease {
                version,
                release_url,
                release_name,
                release_notes,
                published_at,
                strategy,
                asset_name,
                asset_url,
                asset_size,
                expected_sha256,
                sha256sums_url,
            });
        }
    }

    // Fallback: zero-rate-limit `github.com/.../releases/latest` 302 redirect (also uses system curl).
    let version = resolve_latest_tag_via_redirect(REPO_SLUG, &ua, timeout).await?;
    let release_url = format!("https://github.com/{REPO_SLUG}/releases/tag/v{version}");
    let asset_name = deterministic_asset_name(&version, strategy);
    let asset_url = asset_name
        .as_deref()
        .map(|name| format!("{ALLOWED_DOWNLOAD_PREFIX}v{version}/{name}"));
    let sha256sums_url = Some(format!(
        "{ALLOWED_DOWNLOAD_PREFIX}v{version}/SHA256SUMS.txt"
    ));

    Ok(ResolvedRelease {
        version: version.clone(),
        release_url,
        release_name: Some(format!("TokenPulse v{version}")),
        release_notes: None,
        published_at: None,
        strategy,
        asset_name,
        asset_url,
        asset_size: None,
        expected_sha256: None,
        sha256sums_url,
    })
}

/// Read-only release check against GitHub Releases.
pub(crate) async fn version_check_get() -> Response {
    let current = env!("CARGO_PKG_VERSION").to_owned();
    let checked_at = Utc::now().to_rfc3339();
    match fetch_latest_release(Duration::from_secs(12)).await {
        Ok(rel) => {
            let has_update = is_newer_version(&rel.version, &current);
            let can_auto_update =
                has_update && rel.strategy.can_auto_update() && rel.asset_url.is_some();
            Json(VersionCheckResult {
                ok: true,
                current_version: current,
                latest_version: Some(rel.version),
                has_update,
                release_url: rel.release_url,
                release_name: rel.release_name,
                release_notes: rel.release_notes,
                published_at: rel.published_at,
                can_auto_update,
                install_strategy: rel.strategy,
                asset_name: rel.asset_name,
                asset_size: rel.asset_size,
                checked_at,
                error: None,
            })
            .into_response()
        }
        Err(err) => Json(VersionCheckResult {
            ok: false,
            current_version: current,
            latest_version: None,
            has_update: false,
            release_url: RELEASES_PAGE_URL.to_owned(),
            release_name: None,
            release_notes: None,
            published_at: None,
            can_auto_update: false,
            install_strategy: current_install_strategy(),
            asset_name: None,
            asset_size: None,
            checked_at,
            error: Some(err.to_string()),
        })
        .into_response(),
    }
}

pub(crate) async fn update_status_get(State(state): State<Arc<AppState>>) -> Response {
    Json(state.updater.snapshot()).into_response()
}

pub(crate) async fn update_start_post(State(state): State<Arc<AppState>>) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let initial = match state.updater.try_begin() {
        Ok(st) => st,
        Err(code) => {
            return (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response();
        }
    };
    let updater = Arc::clone(&state.updater);
    let data_dir = state.usage.snapshot().data_dir;
    let shutdown = state.shutdown.clone();
    tokio::spawn(run_update_job(updater, data_dir, shutdown));
    (StatusCode::ACCEPTED, Json(initial)).into_response()
}

#[allow(clippy::too_many_lines)]
async fn run_update_job(
    updater: Arc<UpdateManager>,
    data_dir: PathBuf,
    #[cfg_attr(
        not(any(target_os = "windows", target_os = "linux")),
        allow(unused_variables)
    )]
    shutdown: CancellationToken,
) {
    let current = env!("CARGO_PKG_VERSION");
    let rel = match fetch_latest_release(Duration::from_secs(15)).await {
        Ok(r) => r,
        Err(err) => {
            updater.fail(format!("无法获取最新版本信息：{err}"));
            return;
        }
    };

    if !is_newer_version(&rel.version, current) {
        updater.update(|s| {
            s.running = false;
            "done".clone_into(&mut s.stage);
            s.target_version = Some(rel.version.clone());
            s.percent = 100;
            s.message = format!("当前 v{current} 已是最新版本，无需更新。");
        });
        return;
    }

    let (Some(asset_name), Some(asset_url)) = (rel.asset_name.clone(), rel.asset_url.clone())
    else {
        updater.fail(format!(
            "最新 Release v{} 中未找到适配当前平台的安装包，请前往 GitHub Releases 手动下载。",
            rel.version
        ));
        return;
    };

    if !asset_url.starts_with(ALLOWED_DOWNLOAD_PREFIX) {
        updater.fail("安装包下载地址不属于官方仓库，已中止下载。");
        return;
    }

    let ua = format!("TokenPulse/{current}");

    // Resolve mandatory expected SHA-256 hash (GitHub API digest or SHA256SUMS.txt).
    let expected_sha256 = if let Some(hash) = rel.expected_sha256.clone() {
        Some(hash)
    } else if let Some(sums_url) = rel.sha256sums_url.as_deref() {
        if sums_url.starts_with(ALLOWED_DOWNLOAD_PREFIX) {
            fetch_text_with_retry(sums_url, &ua, Duration::from_secs(20))
                .await
                .ok()
                .and_then(|txt| parse_sha256sums(&txt, &asset_name))
        } else {
            None
        }
    } else {
        None
    };

    let Some(expected_sha256) = expected_sha256 else {
        updater.fail("官方 Release 缺少 SHA-256 校验摘要，为保障安全已中止自动更新。");
        return;
    };

    let updates_dir = data_dir.join("updates");
    if let Err(err) = std::fs::create_dir_all(&updates_dir) {
        updater.fail(format!("创建本地更新目录失败：{err}"));
        return;
    }

    let safe_filename = Path::new(&asset_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("tokenpulse-update.bin");
    let final_path = updates_dir.join(safe_filename);
    let tmp_path = updates_dir.join(format!(".{safe_filename}.{}.part", std::process::id()));

    // Reuse an already-downloaded file in updates_dir if its SHA-256 already matches.
    let cached_hit = final_path.is_file()
        && sha256_file(&final_path).is_ok_and(|h| h.eq_ignore_ascii_case(&expected_sha256));

    if cached_hit {
        updater.update(|s| {
            "verifying".clone_into(&mut s.stage);
            s.target_version = Some(rel.version.clone());
            s.asset_name = Some(asset_name.clone());
            s.percent = 100;
            s.message = format!("命中本地已校验安装包 {asset_name}，跳过重复下载…");
        });
    } else {
        let total_hint = rel.asset_size.unwrap_or(0);
        updater.update(|s| {
            "downloading".clone_into(&mut s.stage);
            s.target_version = Some(rel.version.clone());
            s.asset_name = Some(asset_name.clone());
            s.total_bytes = total_hint;
            s.downloaded_bytes = 0;
            s.percent = 0;
            s.message = format!("正在下载 {asset_name}…");
        });

        let summary = match download_file_resilient(
            &asset_url,
            &ua,
            &tmp_path,
            total_hint,
            MAX_DOWNLOAD_BYTES,
            |prog| {
                updater.update(|s| {
                    s.downloaded_bytes = prog.downloaded_bytes;
                    s.total_bytes = prog.total_bytes;
                    s.percent = prog.percent;
                    s.message = if prog.retrying {
                        if prog.downloaded_bytes > 0 && prog.total_bytes > 0 {
                            format!(
                                "网络波动，正在第 {}/{} 次自动断点续传（{:.1} / {:.1} MB）…",
                                prog.attempt,
                                prog.max_attempts,
                                bytes_to_mb(prog.downloaded_bytes),
                                bytes_to_mb(prog.total_bytes)
                            )
                        } else {
                            format!(
                                "网络波动，正在第 {}/{} 次自动重试下载 {asset_name}…",
                                prog.attempt, prog.max_attempts
                            )
                        }
                    } else if prog.total_bytes > 0 {
                        format!(
                            "正在下载 {asset_name}（{:.1} / {:.1} MB · {}%）",
                            bytes_to_mb(prog.downloaded_bytes),
                            bytes_to_mb(prog.total_bytes),
                            prog.percent
                        )
                    } else {
                        format!(
                            "正在下载 {asset_name}（{:.1} MB）",
                            bytes_to_mb(prog.downloaded_bytes)
                        )
                    };
                });
            },
        )
        .await
        {
            Ok(s) => s,
            Err(err) => {
                updater.fail(format!("{err}"));
                return;
            }
        };

        updater.update(|s| {
            "verifying".clone_into(&mut s.stage);
            s.downloaded_bytes = summary.downloaded_bytes;
            s.percent = 100;
            "正在核验安装包 SHA-256 完整性…".clone_into(&mut s.message);
        });

        if !summary.sha256_hex.eq_ignore_ascii_case(&expected_sha256) {
            let _ = std::fs::remove_file(&tmp_path);
            updater.fail(format!(
                "SHA-256 校验失败（预期 {}…，实际 {}…），已删除损坏文件。",
                expected_sha256.get(..12).unwrap_or(&expected_sha256),
                summary.sha256_hex.get(..12).unwrap_or(&summary.sha256_hex)
            ));
            return;
        }

        if let Err(err) = std::fs::rename(&tmp_path, &final_path) {
            let _ = std::fs::remove_file(&tmp_path);
            updater.fail(format!("保存校验后的安装包失败：{err}"));
            return;
        }
    }

    updater.update(|s| {
        "installing".clone_into(&mut s.stage);
        s.downloaded_path = Some(final_path.display().to_string());
        s.message = format!("SHA-256 校验通过，正在准备安装 v{}…", rel.version);
    });

    match rel.strategy {
        InstallStrategy::WindowsNsis => {
            #[cfg(target_os = "windows")]
            {
                if let Err(err) = spawn_windows_silent_updater(&final_path, &updates_dir) {
                    updater.fail(format!("启动 Windows 自动更新器失败：{err}"));
                    return;
                }
                updater.update(|s| {
                    s.running = false;
                    "restarting".clone_into(&mut s.stage);
                    s.message = format!(
                        "正在自动安装 v{} 并重启 TokenPulse，窗口将在几秒后重新打开…",
                        rel.version
                    );
                });
                tokio::time::sleep(Duration::from_millis(900)).await;
                shutdown.cancel();
            }
            #[cfg(not(target_os = "windows"))]
            {
                updater.fail("当前平台不支持 Windows 安装包");
            }
        }
        InstallStrategy::LinuxSelfReplace => {
            #[cfg(target_os = "linux")]
            {
                let replaced_exe = match apply_linux_user_update(&final_path, &updates_dir).await {
                    Ok(exe) => exe,
                    Err(err) => {
                        updater.fail(format!("Linux 自动更新失败：{err}"));
                        return;
                    }
                };
                updater.update(|s| {
                    s.running = false;
                    "restarting".clone_into(&mut s.stage);
                    s.message = format!("已替换至 v{}，正在重启服务…", rel.version);
                });
                tokio::time::sleep(Duration::from_millis(900)).await;
                trigger_linux_restart(&replaced_exe, &shutdown);
            }
            #[cfg(not(target_os = "linux"))]
            {
                updater.fail("当前平台不支持 Linux 自替换更新");
            }
        }
        InstallStrategy::DebManual => {
            let file_name = final_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default();
            let (cmd, message) = if final_path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("AppImage"))
            {
                let current_appimage = std::env::var("APPIMAGE")
                    .ok()
                    .filter(|s| !s.trim().is_empty());
                let cmd = if let Some(target) = current_appimage {
                    format!(
                        "chmod +x \"{}\" && mv -f \"{}\" \"{}\"",
                        final_path.display(),
                        final_path.display(),
                        target
                    )
                } else {
                    format!(
                        "chmod +x \"{}\" && \"{}\"",
                        final_path.display(),
                        final_path.display()
                    )
                };
                (
                    cmd,
                    format!(
                        "v{} 通用 Linux AppImage 已下载并通过 SHA-256 校验，执行下方命令即可替换并运行。",
                        rel.version
                    ),
                )
            } else if final_path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("rpm"))
            {
                (
                    format!("sudo dnf install -y \"{}\"", final_path.display()),
                    format!(
                        "v{} RPM 安装包已下载并通过 SHA-256 校验，请在终端执行下方命令完成升级（openSUSE 可用 sudo zypper install）。",
                        rel.version
                    ),
                )
            } else if file_name.ends_with(".tar.gz") {
                (
                    format!(
                        "TMP=$(mktemp -d) && tar -xzf \"{}\" -C \"$TMP\" && sh \"$TMP\"/*/install.sh && rm -rf \"$TMP\"",
                        final_path.display()
                    ),
                    format!(
                        "v{} 通用 Linux 桌面包已下载并通过 SHA-256 校验，请在终端执行下方命令完成升级。",
                        rel.version
                    ),
                )
            } else {
                (
                    format!("sudo apt install -y \"{}\"", final_path.display()),
                    format!(
                        "v{} 已下载并通过 SHA-256 校验（系统目录安装需管理员权限，请在终端执行下方命令完成升级）。",
                        rel.version
                    ),
                )
            };
            updater.update(|s| {
                s.running = false;
                "manual_install".clone_into(&mut s.stage);
                s.manual_command = Some(cmd);
                s.message = message;
            });
        }
        InstallStrategy::Manual => {
            updater.fail(format!(
                "请前往 https://github.com/{REPO_SLUG}/releases 手动下载安装 v{}。",
                rel.version
            ));
        }
    }
}

#[allow(clippy::cast_precision_loss)]
fn bytes_to_mb(bytes: u64) -> f64 {
    (bytes as f64) / (1024.0 * 1024.0)
}

#[cfg(any(target_os = "windows", test))]
fn ps_single_quote(text: &str) -> String {
    text.replace('\'', "''")
}

#[cfg(any(target_os = "windows", test))]
#[allow(clippy::too_many_lines)]
fn build_windows_update_script(
    pid: u32,
    setup_exe: &Path,
    install_root: &Path,
    relaunch_exe: &Path,
    script_path: &Path,
    log_path: &Path,
    is_cli: bool,
) -> String {
    let setup_str = ps_single_quote(&setup_exe.display().to_string());
    let root_str = ps_single_quote(&install_root.display().to_string());
    let relaunch_str = ps_single_quote(&relaunch_exe.display().to_string());
    let script_str = ps_single_quote(&script_path.display().to_string());
    let log_str = ps_single_quote(&log_path.display().to_string());

    let process_name = if is_cli {
        "tokenpulse-cli"
    } else {
        "TokenPulse"
    };
    let relaunch_block = if is_cli {
        format!(
            "  Start-Process -WindowStyle Hidden -WorkingDirectory '{root_str}' -FilePath '{relaunch_str}' -ArgumentList 'web','--no-open'"
        )
    } else {
        format!(
            "  # Launch via explorer.exe first so TokenPulse starts inside the interactive desktop shell\n  # with SW_SHOWNORMAL and foreground rights instead of inheriting hidden PowerShell flags.\n  Start-Process -FilePath 'explorer.exe' -ArgumentList '\"{relaunch_str}\"'\n  Start-Sleep -Milliseconds 1800\n  $nowUp = Get-Process -Name 'TokenPulse' -ErrorAction SilentlyContinue\n  if (-not $nowUp) {{\n    Write-UpdateLog 'explorer.exe did not spawn TokenPulse yet; falling back to Start-Process -WindowStyle Normal'\n    Start-Process -WindowStyle Normal -WorkingDirectory '{root_str}' -FilePath '{relaunch_str}'\n  }}"
        )
    };

    // Note: NSIS requires `/D=<dir>` as the final unquoted parameter when using `/S`.
    // Prefix with UTF-8 BOM so Windows PowerShell 5.1 always decodes non-ASCII paths cleanly.
    format!(
        "\u{FEFF}$ErrorActionPreference = 'Continue'
$logPath = '{log_str}'
function Write-UpdateLog([string]$msg) {{
  try {{
    $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    Add-Content -Path $logPath -Value \"[$ts] $msg\" -Encoding UTF8
  }} catch {{}}
}}

Write-UpdateLog 'Updater script started (oldPid={pid}, root={root_str})'

$oldPid = {pid}
for ($i = 0; $i -lt 25; $i++) {{
  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {{ break }}
  Start-Sleep -Milliseconds 300
}}
if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) {{
  Write-UpdateLog \"Old process $oldPid still alive after 7.5s; forcing stop\"
  Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 600
}}
Write-UpdateLog 'Old process exited; waiting for binary lock release'
Start-Sleep -Milliseconds 400

$targetExe = '{relaunch_str}'
for ($i = 0; $i -lt 50; $i++) {{
  if (-not (Test-Path -LiteralPath $targetExe)) {{ break }}
  try {{
    $fs = [System.IO.File]::Open($targetExe, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    $fs.Close()
    break
  }} catch {{
    Start-Sleep -Milliseconds 200
  }}
}}

$env:TOKENPULSE_UPDATER_RELAUNCH = '1'
$nsisArgs = '/S /D=' + '{root_str}'
Write-UpdateLog \"Launching installer: {setup_str} $nsisArgs\"
$exitCode = -1
for ($attempt = 1; $attempt -le 2; $attempt++) {{
  try {{
    $proc = Start-Process -Wait -PassThru -FilePath '{setup_str}' -ArgumentList $nsisArgs
    $exitCode = if ($null -ne $proc) {{ $proc.ExitCode }} else {{ -1 }}
    Write-UpdateLog \"Installer attempt $attempt exited with code $exitCode\"
    if ($exitCode -eq 0) {{ break }}
  }} catch {{
    Write-UpdateLog \"Installer attempt $attempt threw: $($_.Exception.Message)\"
  }}
  Start-Sleep -Milliseconds 1500
}}

Start-Sleep -Milliseconds 800
if (Test-Path -LiteralPath '{relaunch_str}') {{
  $alreadyUp = Get-Process -Name '{process_name}' -ErrorAction SilentlyContinue
  if ($alreadyUp -and '{process_name}' -eq 'tokenpulse-cli') {{
    Write-UpdateLog 'CLI already running'
  }} elseif ($alreadyUp) {{
    Write-UpdateLog \"TokenPulse already running (PID $($alreadyUp[0].Id)); activating main window via explorer.exe\"
    try {{ Start-Process -FilePath 'explorer.exe' -ArgumentList '\"{relaunch_str}\"' }} catch {{}}
  }} else {{
    Write-UpdateLog 'Relaunching {relaunch_str}'
    try {{
{relaunch_block}
    }} catch {{
      Write-UpdateLog \"Relaunch threw: $($_.Exception.Message)\"
    }}
    Start-Sleep -Milliseconds 1500
    $nowUp = Get-Process -Name '{process_name}' -ErrorAction SilentlyContinue
    if ($nowUp) {{
      Write-UpdateLog \"Relaunch confirmed (PID $($nowUp[0].Id), hWnd=$($nowUp[0].MainWindowHandle))\"
      if ($nowUp[0].MainWindowHandle -eq 0 -and '{relaunch_str}' -like '*TokenPulse.exe') {{
        Start-Sleep -Milliseconds 1200
        $recheck = Get-Process -Id $nowUp[0].Id -ErrorAction SilentlyContinue
        if ($recheck -and $recheck.MainWindowHandle -eq 0) {{
          Write-UpdateLog 'MainWindowHandle still 0; sending second activation via explorer.exe'
          try {{ Start-Process -FilePath 'explorer.exe' -ArgumentList '\"{relaunch_str}\"' }} catch {{}}
        }}
      }}
    }} else {{
      Write-UpdateLog 'Relaunch still not detected; retrying'
      try {{
{relaunch_block}
      }} catch {{}}
    }}
  }}
}} else {{
  Write-UpdateLog 'Relaunch skipped: binary missing at {relaunch_str}'
}}

try {{
  Remove-Item -LiteralPath '{script_str}' -Force -ErrorAction SilentlyContinue
}} catch {{}}
Write-UpdateLog 'Updater script finished'
"
    )
}

#[cfg(target_os = "windows")]
fn resolve_powershell_exe() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .map(|root| root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .filter(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from("powershell.exe"))
}

#[cfg(target_os = "windows")]
fn resolve_windows_install_root() -> (PathBuf, PathBuf) {
    let current_exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("TokenPulse.exe"));
    let bin_dir = current_exe.parent().map(Path::to_path_buf);
    let in_bin_folder = bin_dir
        .as_deref()
        .and_then(Path::file_name)
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("bin"));

    let install_root = if in_bin_folder {
        bin_dir
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
    } else {
        None
    }
    .unwrap_or_else(|| {
        if Path::new(r"D:\").exists() {
            PathBuf::from(r"D:\TokenPulse")
        } else {
            dirs::data_local_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("TokenPulse")
        }
    });

    let is_cli = current_exe
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().contains("cli"));
    let relaunch_exe = if is_cli {
        install_root.join("bin").join("tokenpulse-cli.exe")
    } else {
        install_root.join("bin").join("TokenPulse.exe")
    };
    (install_root, relaunch_exe)
}

#[cfg(target_os = "windows")]
fn spawn_windows_silent_updater(setup_exe: &Path, updates_dir: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;

    // IMPORTANT: Do NOT combine CREATE_NO_WINDOW with DETACHED_PROCESS —
    // Windows PowerShell silently exits with code 0 without executing `-File`
    // when both flags are set simultaneously. CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    // detaches cleanly from the parent process and runs hidden reliably.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    let (install_root, relaunch_exe) = resolve_windows_install_root();
    let pid = std::process::id();
    let script_path = updates_dir.join(format!("apply-update-{pid}.ps1"));
    let log_path = updates_dir.join("last-update.log");

    // Clean up stale updater scripts from earlier runs.
    if let Ok(entries) = std::fs::read_dir(updates_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p != script_path
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("ps1"))
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("apply-update-"))
            {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    let is_cli = relaunch_exe
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().contains("cli"));

    let script = build_windows_update_script(
        pid,
        setup_exe,
        &install_root,
        &relaunch_exe,
        &script_path,
        &log_path,
        is_cli,
    );

    std::fs::write(&script_path, script.as_bytes()).context("写入更新脚本失败")?;

    let powershell_exe = resolve_powershell_exe();
    std::process::Command::new(&powershell_exe)
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(&script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .context("拉起后台 PowerShell 更新器失败")?;

    Ok(())
}

#[cfg(target_os = "linux")]
async fn apply_linux_user_update(pkg_path: &Path, updates_dir: &Path) -> Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    let current_exe = std::env::current_exe().context("无法确定当前可执行文件路径")?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| anyhow!("无法确定可执行文件目录"))?;

    let stage = tempfile::tempdir_in(updates_dir).context("创建解压临时目录失败")?;
    let extract_script = r#"set -eu
PKG="$1"
OUT="$2"
case "$PKG" in
  *.tar.gz|*.tgz)
    tar -xzf "$PKG" -C "$OUT"
    BIN="$(find "$OUT" -maxdepth 3 -type f -name tokenpulse | head -n 1)"
    [ -n "$BIN" ] && [ -f "$BIN" ] || exit 1
    cp "$BIN" "$OUT/.extracted-tokenpulse"
    ;;
  *)
    if command -v dpkg-deb >/dev/null 2>&1; then
      dpkg-deb -x "$PKG" "$OUT"
    elif command -v bsdtar >/dev/null 2>&1; then
      WORK="$OUT/.bsdtar"
      mkdir -p "$WORK"
      bsdtar -xf "$PKG" -C "$WORK"
      DATA_TAR="$(ls "$WORK"/data.tar.* 2>/dev/null | head -n 1)"
      [ -n "$DATA_TAR" ] || exit 1
      bsdtar -xf "$DATA_TAR" -C "$OUT"
    else
      WORK="$OUT/.ar"
      mkdir -p "$WORK"
      (cd "$WORK" && ar x "$PKG")
      DATA_TAR="$(ls "$WORK"/data.tar.* 2>/dev/null | head -n 1)"
      [ -n "$DATA_TAR" ] || exit 1
      tar -xf "$DATA_TAR" -C "$OUT"
    fi
    [ -f "$OUT/usr/bin/tokenpulse" ] || exit 1
    cp "$OUT/usr/bin/tokenpulse" "$OUT/.extracted-tokenpulse"
    ;;
esac
"#;

    let out = tokio::process::Command::new("sh")
        .args(["-c", extract_script, "tokenpulse-update"])
        .arg(pkg_path)
        .arg(stage.path())
        .stdin(Stdio::null())
        .output()
        .await
        .context("解压更新包失败")?;
    if !out.status.success() {
        bail!(
            "解压更新包失败：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }

    let extracted_bin = stage.path().join(".extracted-tokenpulse");
    if !extracted_bin.is_file() {
        bail!("更新包中缺少 tokenpulse 可执行文件");
    }

    let tmp_bin = exe_dir.join(format!(".tokenpulse.update.{}", std::process::id()));
    std::fs::copy(&extracted_bin, &tmp_bin)
        .with_context(|| format!("无法写入 {}", tmp_bin.display()))?;
    std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755))
        .context("设置新二进制权限失败")?;
    std::fs::rename(&tmp_bin, &current_exe)
        .with_context(|| format!("原子替换 {} 失败", current_exe.display()))?;

    Ok(current_exe)
}

#[cfg(target_os = "linux")]
fn trigger_linux_restart(replaced_exe: &Path, shutdown: &CancellationToken) {
    // Under systemd --user, request an immediate non-blocking restart so systemd's
    // cgroup manager cleanly stops this process and launches the updated binary.
    if std::env::var_os("INVOCATION_ID").is_some() {
        let queued = std::process::Command::new("systemctl")
            .args(["--user", "restart", "--no-block", "tokenpulse-web.service"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if queued {
            return;
        }
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let exe_str = replaced_exe.display().to_string();
    let mut cmd = std::process::Command::new("sh");
    cmd.arg("-c")
        .arg("nohup sh -c 'sleep 1.2; exec \"$@\"' tokenpulse-respawn \"$@\" >/dev/null 2>&1 </dev/null &")
        .arg("tokenpulse-launcher")
        .arg(exe_str)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = cmd.spawn();
    shutdown.cancel();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_versions_accurately() {
        assert!(is_newer_version("2.8.2", "2.8.1"));
        assert!(is_newer_version("v2.10.0", "2.8.9"));
        assert!(is_newer_version("3.0.0", "2.99.99"));
        assert!(!is_newer_version("2.8.1", "2.8.1"));
        assert!(!is_newer_version("2.8.0", "2.8.1"));
        assert!(!is_newer_version("v2.7.9", "2.8.1"));
    }

    #[test]
    fn parses_sha256sums_and_github_digest() {
        let hash = "6642ca1875dbe2589414be8467d9c87550a48f4fee9fbc8866b9ffc053c2a770";
        let text = format!(
            "{hash}  TokenPulse-2.8.1-x64-setup.exe\n\
             203d66f157966ac4ca661b68d8b394379d6e8ed02dbd8e6ed2add077e4bedde1  tokenpulse_2.8.1_amd64.deb\n"
        );
        assert_eq!(
            parse_sha256sums(&text, "TokenPulse-2.8.1-x64-setup.exe").as_deref(),
            Some(hash)
        );
        assert!(parse_sha256sums(&text, "missing.exe").is_none());

        let asset = json!({
            "name": "TokenPulse-2.8.1-x64-setup.exe",
            "digest": format!("sha256:{hash}"),
        });
        assert_eq!(parse_github_digest(&asset).as_deref(), Some(hash));
    }

    #[test]
    fn picks_expected_asset_by_strategy() {
        let assets = vec![
            json!({
                "name": "TokenPulse-2.8.2-x64-setup.exe",
                "browser_download_url": "https://github.com/DoraJasmine/TokenPulse/releases/download/v2.8.2/TokenPulse-2.8.2-x64-setup.exe",
                "size": 12_000_000_u64,
            }),
            json!({
                "name": "tokenpulse_2.8.2_amd64.deb",
                "browser_download_url": "https://github.com/DoraJasmine/TokenPulse/releases/download/v2.8.2/tokenpulse_2.8.2_amd64.deb",
                "size": 15_000_000_u64,
            }),
            json!({
                "name": "tokenpulse_2.8.2_amd64-headless.deb",
                "browser_download_url": "https://github.com/DoraJasmine/TokenPulse/releases/download/v2.8.2/tokenpulse_2.8.2_amd64-headless.deb",
                "size": 6_500_000_u64,
            }),
        ];
        let win = pick_asset_for_strategy(&assets, InstallStrategy::WindowsNsis).expect("win");
        assert_eq!(win.0, "TokenPulse-2.8.2-x64-setup.exe");
    }

    #[test]
    fn builds_windows_update_script_with_bom_logging_and_nsis_args() {
        let script = build_windows_update_script(
            4242,
            Path::new(r"C:\Users\dora's\.tokenpulse\updates\TokenPulse-2.8.4-x64-setup.exe"),
            Path::new(r"D:\TokenPulse"),
            Path::new(r"D:\TokenPulse\bin\TokenPulse.exe"),
            Path::new(r"C:\Users\dora's\.tokenpulse\updates\apply-update-4242.ps1"),
            Path::new(r"C:\Users\dora's\.tokenpulse\updates\last-update.log"),
            false,
        );
        assert!(script.starts_with('\u{FEFF}'));
        assert!(script.contains("$oldPid = 4242"));
        assert!(
            script.contains(
                "C:\\Users\\dora''s\\.tokenpulse\\updates\\TokenPulse-2.8.4-x64-setup.exe"
            )
        );
        assert!(script.contains("$nsisArgs = '/S /D=' + 'D:\\TokenPulse'"));
        assert!(script.contains("Start-Process -WindowStyle Normal"));
        assert!(script.contains("last-update.log"));
        let cli = build_windows_update_script(
            4242,
            Path::new("setup.exe"),
            Path::new("."),
            Path::new("tokenpulse-cli.exe"),
            Path::new("update.ps1"),
            Path::new("log"),
            true,
        );
        assert!(cli.contains("Get-Process -Name 'tokenpulse-cli'"));
        assert_eq!(cli.matches("-ArgumentList 'web','--no-open'").count(), 2);
    }
}
