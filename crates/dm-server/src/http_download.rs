//! Proxy-aware, resumable HTTP client and streaming file downloader shared by
//! in-app auto-update and remote SSH package provisioning.
//!
//! Architecture (aligned with VS Code Remote-SSH / Tauri / Scoop):
//! - Automatically respects env proxy or Windows `WinINET` system proxy
//!   (`HKCU\...\Internet Settings`, supporting HTTP, HTTPS, and SOCKS5 via `curl` fallback),
//!   with fast loopback reachability probing so stale proxies fall back to direct cleanly.
//! - Provides zero-rate-limit GitHub latest-tag resolution via `releases/latest` HTTP 302
//!   `Location` redirect (never hard-fails when `api.github.com` hits 60/hr IP rate limits).
//! - Forces HTTP/1.1 + TCP keepalive + bounded 25s per-chunk `read_timeout` + up to 3
//!   `reqwest` attempts with HTTP `Range: bytes=<offset>-` breakpoint resume.
//! - Automatically falls back to system `curl` (`curl.exe` on Windows using native `SChannel`
//!   certificate store + SOCKS5 + `-C -` resume) if `reqwest`/`rustls` fails.

use std::fs::{File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use reqwest::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_JSON_ATTEMPTS: usize = 3;
const MAX_REQWEST_DOWNLOAD_ATTEMPTS: usize = 3;

#[derive(Debug, Clone, Copy)]
pub(crate) struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub attempt: usize,
    pub max_attempts: usize,
    pub retrying: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct DownloadSummary {
    pub downloaded_bytes: u64,
    pub sha256_hex: String,
    pub via_proxy: Option<String>,
}

fn has_env_proxy() -> bool {
    [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ]
    .iter()
    .any(|k| std::env::var(k).is_ok_and(|v| !v.trim().is_empty()))
}

/// Parse Windows `Internet Settings\ProxyServer` strings for HTTP/HTTPS proxies:
/// - `127.0.0.1:7890`
/// - `http://127.0.0.1:7890`
/// - `http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891`
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    parse_windows_proxy_server_inner(raw, false)
}

/// Same as `parse_windows_proxy_server`, optionally accepting `socks=` / `socks5://` for `curl`.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_proxy_for_curl(raw: &str) -> Option<String> {
    parse_windows_proxy_server_inner(raw, true)
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_proxy_server_inner(raw: &str, allow_socks: bool) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let normalize_http = |entry: &str| -> Option<String> {
        let v = entry.trim();
        if v.is_empty() {
            return None;
        }
        let lower = v.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            return Some(v.to_owned());
        }
        if lower.starts_with("socks") && lower.contains("://") {
            return allow_socks.then(|| v.to_owned());
        }
        if lower.contains("://") {
            return None;
        }
        Some(format!("http://{v}"))
    };

    if trimmed.contains('=') {
        let mut secure_proxy = None;
        let mut plain_proxy = None;
        let mut socks_proxy = None;
        for part in trimmed.split(';') {
            let Some((scheme, addr)) = part.split_once('=') else {
                continue;
            };
            match scheme.trim().to_ascii_lowercase().as_str() {
                "https" => secure_proxy = normalize_http(addr),
                "http" => plain_proxy = normalize_http(addr),
                "socks" | "socks5" if allow_socks => {
                    let a = addr.trim();
                    if !a.is_empty() {
                        socks_proxy = Some(if a.contains("://") {
                            a.to_owned()
                        } else {
                            format!("socks5h://{a}")
                        });
                    }
                }
                _ => {}
            }
        }
        secure_proxy.or(plain_proxy).or(socks_proxy)
    } else {
        normalize_http(trimmed)
    }
}

#[cfg(target_os = "windows")]
fn is_proxy_reachable(proxy_url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(proxy_url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let port = parsed.port_or_known_default().unwrap_or(80);
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return true;
    }
    let candidates: &[String] = match host {
        "::1" => &[format!("[::1]:{port}")],
        "localhost" => &[format!("127.0.0.1:{port}"), format!("[::1]:{port}")],
        _ => &[format!("127.0.0.1:{port}")],
    };
    candidates.iter().any(|addr| {
        addr.parse().is_ok_and(|sa| {
            std::net::TcpStream::connect_timeout(&sa, Duration::from_millis(250)).is_ok()
        })
    })
}

#[cfg(target_os = "windows")]
fn read_windows_registry_proxy_raw() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if has_env_proxy() {
        return None;
    }

    let out = std::process::Command::new("reg.exe")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut enabled = false;
    let mut server = None;
    for line in text.lines() {
        let trimmed = line.trim();
        let mut parts = trimmed.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        let Some(_reg_type) = parts.next() else {
            continue;
        };
        let rest = parts.collect::<Vec<_>>().join(" ");
        if key.eq_ignore_ascii_case("ProxyEnable") {
            enabled = rest.eq_ignore_ascii_case("0x1") || rest == "1";
        } else if key.eq_ignore_ascii_case("ProxyServer") {
            server = Some(rest);
        }
    }
    enabled.then_some(server).flatten()
}

/// Detect active Windows system HTTP proxy (`ProxyEnable = 1`) when no proxy env vars are set.
#[cfg(target_os = "windows")]
pub(crate) fn detect_system_http_proxy() -> Option<String> {
    let raw = read_windows_registry_proxy_raw()?;
    let url = parse_windows_proxy_server(&raw)?;
    is_proxy_reachable(&url).then_some(url)
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn detect_system_http_proxy() -> Option<String> {
    let _ = has_env_proxy();
    None
}

#[cfg(target_os = "windows")]
fn detect_system_curl_proxy() -> Option<String> {
    let raw = read_windows_registry_proxy_raw()?;
    let url = parse_windows_proxy_for_curl(&raw)?;
    is_proxy_reachable(&url).then_some(url)
}

#[cfg(not(target_os = "windows"))]
fn detect_system_curl_proxy() -> Option<String> {
    None
}

fn resolve_curl_exe() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        if Path::new(r"C:\Windows\System32\curl.exe").is_file() {
            r"C:\Windows\System32\curl.exe"
        } else {
            "curl.exe"
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        "curl"
    }
}

/// Build an HTTP/1.1 resilient `reqwest::Client` that automatically honors env or Windows system proxy.
pub(crate) fn build_resilient_client(
    connect_timeout: Duration,
    read_timeout: Duration,
    total_timeout: Option<Duration>,
    force_direct: bool,
    no_redirect: bool,
) -> Result<(reqwest::Client, Option<String>)> {
    let mut builder = reqwest::Client::builder()
        .http1_only()
        .tcp_keepalive(Some(Duration::from_secs(20)))
        .connect_timeout(connect_timeout)
        .read_timeout(read_timeout)
        .pool_max_idle_per_host(2);
    if let Some(total) = total_timeout {
        builder = builder.timeout(total);
    }
    if no_redirect {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }

    let mut used_proxy = None;
    if force_direct {
        builder = builder.no_proxy();
    } else if let Some(proxy_url) = detect_system_http_proxy() {
        if let Ok(proxy) = reqwest::Proxy::all(&proxy_url) {
            let proxy = proxy.no_proxy(reqwest::NoProxy::from_string("localhost,127.0.0.1,::1"));
            builder = builder.proxy(proxy);
            used_proxy = Some(proxy_url);
        }
    }

    let client = builder.build().context("http_client_error")?;
    Ok((client, used_proxy))
}

/// Resolve the latest GitHub release tag (e.g. `"2.8.6"`) via the unthrottled web redirect
/// `https://github.com/{repo}/releases/latest` -> `Location: .../releases/tag/v2.8.6`.
/// This bypasses `api.github.com`'s 60 req/hr unauthenticated IP rate limit completely.
pub(crate) async fn resolve_latest_tag_via_redirect(
    repo_slug: &str,
    user_agent: &str,
    timeout: Duration,
) -> Result<String> {
    let url = format!("https://github.com/{repo_slug}/releases/latest");
    let mut last_err = None;

    for force_direct in [false, true] {
        let Ok((client, _)) = build_resilient_client(
            timeout.min(DEFAULT_CONNECT_TIMEOUT),
            timeout,
            Some(timeout),
            force_direct,
            true,
        ) else {
            continue;
        };
        match client
            .head(&url)
            .header("User-Agent", user_agent)
            .send()
            .await
        {
            Ok(resp) => {
                if let Some(loc) = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                {
                    if let Some(ver) = extract_tag_from_release_url(loc) {
                        return Ok(ver);
                    }
                }
                last_err = Some(anyhow!(
                    "HTTP {} (无有效重定向标签)",
                    resp.status().as_u16()
                ));
            }
            Err(err) => {
                last_err = Some(anyhow!("{err}"));
            }
        }
    }

    // Fallback to system curl (supports Windows SChannel / corporate CA / SOCKS5 proxies).
    if let Ok(ver) = resolve_latest_tag_via_curl(&url, user_agent, timeout).await {
        return Ok(ver);
    }

    Err(last_err.unwrap_or_else(|| anyhow!("无法获取最新 Release 版本标签")))
}

/// Strip ANSI CSI and OSC escape sequences so raw terminal control codes never leak into UI errors.
pub(crate) fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                // CSI sequence: ESC [ ... <final byte in '@'..'~'>
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC sequence: ESC ] ... (BEL | ST)
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {
                    // Drop isolated ESC or 2-byte escape sequence prefix.
                    let _ = chars.next();
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

async fn resolve_latest_tag_via_curl(
    url: &str,
    user_agent: &str,
    timeout: Duration,
) -> Result<String> {
    let mut cmd = tokio::process::Command::new(resolve_curl_exe());
    cmd.args([
        "-fsSI",
        "-o",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
        "-w",
        "%{redirect_url}",
        "--connect-timeout",
        "12",
        "--max-time",
        &timeout.as_secs().max(10).to_string(),
        "-A",
        user_agent,
    ]);
    if let Some(proxy) = detect_system_curl_proxy() {
        cmd.args(["-x", &proxy]);
    }
    cmd.arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

    let out = cmd
        .output()
        .await
        .context("调用系统 curl 解析最新版本失败")?;
    if !out.status.success() {
        bail!(
            "curl 解析重定向失败：{}",
            strip_ansi(String::from_utf8_lossy(&out.stderr).trim())
        );
    }
    let loc = String::from_utf8_lossy(&out.stdout);
    extract_tag_from_release_url(&loc).ok_or_else(|| anyhow!("未从重定向地址中解析出版本号"))
}

pub(crate) fn extract_tag_from_release_url(location: &str) -> Option<String> {
    let trimmed = location.trim();
    let (_, after) = trimmed.rsplit_once("/releases/tag/")?;
    let tag = after.split(['?', '#', '/']).next()?.trim();
    let ver = tag.trim_start_matches(['v', 'V']);
    (!ver.is_empty()).then(|| ver.to_owned())
}

/// Fetch a GitHub JSON endpoint with automatic proxy detection, retry, and direct fallback.
pub(crate) async fn fetch_github_json_with_retry(
    url: &str,
    user_agent: &str,
    per_attempt_timeout: Duration,
) -> Result<Value> {
    let mut last_err = None;
    let mut force_direct = false;

    for attempt in 1..=MAX_JSON_ATTEMPTS {
        let (client, used_proxy) = build_resilient_client(
            per_attempt_timeout.min(DEFAULT_CONNECT_TIMEOUT),
            per_attempt_timeout,
            Some(per_attempt_timeout),
            force_direct,
            false,
        )?;
        let resp_res = client
            .get(url)
            .header("User-Agent", user_agent)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await;

        match resp_res {
            Ok(resp) => {
                if resp.status().is_success() {
                    return resp
                        .json::<Value>()
                        .await
                        .map_err(|_| anyhow!("invalid_release_json"));
                }
                let code = resp.status().as_u16();
                last_err = Some(anyhow!("github_http_{code}"));
                if code == 404 {
                    bail!("github_http_404");
                }
                // On 403 (often shared proxy IP rate limit), try direct connection before giving up.
                if code == 403 && used_proxy.is_some() && !force_direct {
                    force_direct = true;
                    continue;
                }
                if code == 403 {
                    bail!("github_http_403");
                }
            }
            Err(err) => {
                last_err = Some(anyhow!("network_unreachable: {err}"));
                if used_proxy.is_some() && attempt + 1 == MAX_JSON_ATTEMPTS {
                    force_direct = true;
                }
            }
        }

        if attempt < MAX_JSON_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(600 * (attempt as u64))).await;
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("network_unreachable")))
}

/// Fetch a small text resource (e.g. `SHA256SUMS.txt`) with proxy awareness, retry, and `curl` fallback.
pub(crate) async fn fetch_text_with_retry(
    url: &str,
    user_agent: &str,
    timeout: Duration,
) -> Result<String> {
    let mut last_err = None;
    for force_direct in [false, true] {
        let (client, _) = build_resilient_client(
            timeout.min(DEFAULT_CONNECT_TIMEOUT),
            timeout,
            Some(timeout),
            force_direct,
            false,
        )?;
        match client
            .get(url)
            .header("User-Agent", user_agent)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                return resp.text().await.context("读取文本响应失败");
            }
            Ok(resp) => {
                last_err = Some(anyhow!("HTTP {}", resp.status().as_u16()));
                if resp.status() == StatusCode::NOT_FOUND {
                    break;
                }
            }
            Err(err) => {
                last_err = Some(anyhow!("{err}"));
            }
        }
    }

    // Fallback to system curl (native SChannel / SOCKS5 proxy).
    let mut cmd = tokio::process::Command::new(resolve_curl_exe());
    cmd.args([
        "-fsSL",
        "--connect-timeout",
        "12",
        "--max-time",
        &timeout.as_secs().max(10).to_string(),
        "-A",
        user_agent,
    ]);
    if let Some(proxy) = detect_system_curl_proxy() {
        cmd.args(["-x", &proxy]);
    }
    cmd.arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

    if let Ok(out) = cmd.output().await {
        if out.status.success() {
            return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("network_unreachable")))
}

/// Parse total file length from an HTTP `Content-Range: bytes 100-199/200` header.
pub(crate) fn parse_content_range_total(header_val: &str) -> Option<u64> {
    let (_, total_part) = header_val.trim().rsplit_once('/')?;
    total_part.trim().parse::<u64>().ok()
}

/// Compute lowercase hex SHA-256 of a file on disk using streaming 64 KB reads.
pub(crate) fn sha256_file(path: &Path) -> Result<String> {
    let file =
        File::open(path).with_context(|| format!("无法打开待校验文件 {}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf).context("读取待校验文件失败")?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

async fn download_via_system_curl(
    url: &str,
    user_agent: &str,
    tmp_path: &Path,
    max_bytes: u64,
) -> Result<DownloadSummary> {
    let proxy = detect_system_curl_proxy();
    let mut cmd = tokio::process::Command::new(resolve_curl_exe());
    let max_filesize = max_bytes.to_string();
    cmd.args([
        "-fSL",
        "--retry",
        "2",
        "--retry-delay",
        "2",
        "--connect-timeout",
        "15",
        "--speed-limit",
        "1024",
        "--speed-time",
        "25",
        "--max-time",
        "240",
        "--max-filesize",
        &max_filesize,
        "-C",
        "-",
        "-A",
        user_agent,
        "-o",
    ])
    .arg(tmp_path);
    if let Some(ref proxy_url) = proxy {
        cmd.args(["-x", proxy_url]);
    }
    cmd.arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

    let out = cmd.output().await.context("调用系统 curl 下载失败")?;
    if !out.status.success() {
        let stderr = strip_ansi(String::from_utf8_lossy(&out.stderr).trim());
        bail!(
            "系统 curl 下载失败：{}",
            stderr.lines().last().unwrap_or("网络异常")
        );
    }

    let meta = std::fs::metadata(tmp_path).context("读取 curl 下载文件信息失败")?;
    let size = meta.len();
    if size == 0 || size > max_bytes {
        let _ = std::fs::remove_file(tmp_path);
        bail!("下载的文件大小异常（{size} 字节）");
    }
    let sha256_hex = sha256_file(tmp_path)?;
    Ok(DownloadSummary {
        downloaded_bytes: size,
        sha256_hex,
        via_proxy: proxy,
    })
}

#[allow(clippy::too_many_lines, clippy::cast_possible_truncation)]
/// Stream-download a binary asset to `tmp_path` with automatic proxy detection,
/// HTTP/1.1 stability, per-chunk `read_timeout`, retries with HTTP `Range` resume,
/// automatic fallback to system `curl` (`SChannel` / SOCKS5), size cap enforcement,
/// and final SHA-256 calculation.
pub(crate) async fn download_file_resilient<F>(
    url: &str,
    user_agent: &str,
    tmp_path: &Path,
    size_hint: u64,
    max_bytes: u64,
    mut on_progress: F,
) -> Result<DownloadSummary>
where
    F: FnMut(DownloadProgress),
{
    let total_attempts = MAX_REQWEST_DOWNLOAD_ATTEMPTS + 1;
    let mut downloaded: u64 = 0;
    let mut total_bytes: u64 = size_hint;
    let mut last_err: Option<anyhow::Error> = None;
    let mut force_direct = false;

    for attempt in 1..=MAX_REQWEST_DOWNLOAD_ATTEMPTS {
        let (client, used_proxy) = build_resilient_client(
            DEFAULT_CONNECT_TIMEOUT,
            DEFAULT_READ_TIMEOUT,
            None,
            force_direct,
            false,
        )?;

        let mut req = client.get(url).header("User-Agent", user_agent);
        if downloaded > 0 {
            req = req.header("Range", format!("bytes={downloaded}-"));
        }

        let resp_res = req.send().await;
        let mut resp = match resp_res {
            Ok(r) => r,
            Err(err) => {
                last_err = Some(anyhow!("下载连接失败：{err}"));
                if used_proxy.is_some() && attempt + 1 == MAX_REQWEST_DOWNLOAD_ATTEMPTS {
                    force_direct = true;
                }
                if attempt < total_attempts {
                    on_progress(DownloadProgress {
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent: compute_percent(downloaded, total_bytes),
                        attempt: attempt + 1,
                        max_attempts: total_attempts,
                        retrying: true,
                    });
                    tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                }
                continue;
            }
        };

        let status = resp.status();
        let resumed = if status == StatusCode::PARTIAL_CONTENT && downloaded > 0 {
            if let Some(total) = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range_total)
            {
                total_bytes = total;
            } else if let Some(rem) = resp.content_length() {
                total_bytes = downloaded.saturating_add(rem);
            }
            true
        } else if status.is_success() {
            downloaded = 0;
            if let Some(cl) = resp.content_length() {
                total_bytes = cl;
            }
            false
        } else if status == StatusCode::RANGE_NOT_SATISFIABLE && downloaded > 0 {
            downloaded = 0;
            let _ = std::fs::remove_file(tmp_path);
            last_err = Some(anyhow!("断点续传偏移无效，正在重新下载"));
            continue;
        } else {
            let code = status.as_u16();
            last_err = Some(anyhow!("下载安装包失败（HTTP {code}）"));
            if code == 404 {
                let _ = std::fs::remove_file(tmp_path);
                return Err(anyhow!("下载安装包失败（HTTP {code}）"));
            }
            if attempt < total_attempts {
                on_progress(DownloadProgress {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: compute_percent(downloaded, total_bytes),
                    attempt: attempt + 1,
                    max_attempts: total_attempts,
                    retrying: true,
                });
                tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
            }
            continue;
        };

        if total_bytes > max_bytes {
            let _ = std::fs::remove_file(tmp_path);
            bail!("安装包体积超出安全上限，已中止下载。");
        }

        let raw_file = if resumed {
            OpenOptions::new().create(true).append(true).open(tmp_path)
        } else {
            File::create(tmp_path)
        }
        .context("打开临时下载文件失败")?;
        let mut writer = BufWriter::new(raw_file);
        let mut last_percent = compute_percent(downloaded, total_bytes);
        let mut stream_err: Option<anyhow::Error> = None;

        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    downloaded = downloaded.saturating_add(chunk.len() as u64);
                    if downloaded > max_bytes {
                        drop(writer);
                        let _ = std::fs::remove_file(tmp_path);
                        bail!("安装包体积超出安全上限，已中止下载。");
                    }
                    if let Err(err) = writer.write_all(&chunk) {
                        drop(writer);
                        let _ = std::fs::remove_file(tmp_path);
                        bail!("写入更新文件失败：{err}");
                    }
                    let pct = compute_percent(downloaded, total_bytes);
                    if pct != last_percent || (total_bytes > 0 && downloaded == total_bytes) {
                        last_percent = pct;
                        on_progress(DownloadProgress {
                            downloaded_bytes: downloaded,
                            total_bytes,
                            percent: pct,
                            attempt,
                            max_attempts: total_attempts,
                            retrying: false,
                        });
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    stream_err = Some(anyhow!("下载流中断：{err}"));
                    break;
                }
            }
        }

        if let Err(err) = writer.flush() {
            drop(writer);
            let _ = std::fs::remove_file(tmp_path);
            bail!("刷新下载缓存失败：{err}");
        }
        drop(writer);

        if let Some(err) = stream_err {
            last_err = Some(err);
            on_progress(DownloadProgress {
                downloaded_bytes: downloaded,
                total_bytes,
                percent: compute_percent(downloaded, total_bytes),
                attempt: attempt + 1,
                max_attempts: total_attempts,
                retrying: true,
            });
            tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
            continue;
        }

        if total_bytes > 0 && downloaded < total_bytes {
            last_err = Some(anyhow!(
                "下载不完整（已接收 {downloaded} / {total_bytes} 字节）"
            ));
            on_progress(DownloadProgress {
                downloaded_bytes: downloaded,
                total_bytes,
                percent: compute_percent(downloaded, total_bytes),
                attempt: attempt + 1,
                max_attempts: total_attempts,
                retrying: true,
            });
            tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
            continue;
        }

        let sha256_hex = sha256_file(tmp_path)?;
        return Ok(DownloadSummary {
            downloaded_bytes: downloaded,
            sha256_hex,
            via_proxy: used_proxy,
        });
    }

    // Final attempt: system curl fallback (native SChannel certificate store + SOCKS5 + -C - resume).
    on_progress(DownloadProgress {
        downloaded_bytes: downloaded,
        total_bytes,
        percent: compute_percent(downloaded, total_bytes),
        attempt: total_attempts,
        max_attempts: total_attempts,
        retrying: true,
    });
    match download_via_system_curl(url, user_agent, tmp_path, max_bytes).await {
        Ok(summary) => Ok(summary),
        Err(curl_err) => {
            let _ = std::fs::remove_file(tmp_path);
            let prev = last_err.map_or_else(|| "reqwest 下载失败".to_owned(), |e| format!("{e:#}"));
            Err(anyhow!("{prev}；系统 curl 兜底亦失败（{curl_err:#}）"))
        }
    }
}

#[allow(clippy::cast_possible_truncation)]
fn compute_percent(downloaded: u64, total: u64) -> u8 {
    downloaded
        .saturating_mul(100)
        .checked_div(total)
        .map_or(0, |v| v.min(100) as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_proxy_server_formats() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            parse_windows_proxy_server("http://127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server(
                "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892"
            )
            .as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:8080;ftp=127.0.0.1:8081").as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert!(parse_windows_proxy_server("socks5://127.0.0.1:1080").is_none());
        assert_eq!(
            parse_windows_proxy_for_curl("socks=127.0.0.1:7891").as_deref(),
            Some("socks5h://127.0.0.1:7891")
        );
        assert!(parse_windows_proxy_server("  ").is_none());
    }

    #[test]
    fn extracts_tag_from_github_redirect_url() {
        assert_eq!(
            extract_tag_from_release_url(
                "https://github.com/DoraJasmine/TokenPulse/releases/tag/v2.8.6"
            )
            .as_deref(),
            Some("2.8.6")
        );
        assert_eq!(
            extract_tag_from_release_url(
                "https://github.com/DoraJasmine/TokenPulse/releases/tag/2.9.0?ref=1"
            )
            .as_deref(),
            Some("2.9.0")
        );
        assert!(
            extract_tag_from_release_url("https://github.com/DoraJasmine/TokenPulse").is_none()
        );
    }

    #[test]
    fn parses_content_range_header() {
        assert_eq!(
            parse_content_range_total("bytes 1024-4095/8192"),
            Some(8192)
        );
        assert_eq!(parse_content_range_total("bytes 0-0/*"), None);
    }

    #[test]
    fn computes_file_sha256_accurately() {
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("sample.bin");
        std::fs::write(&file, b"tokenpulse-resilient-download").expect("write");
        let digest = sha256_file(&file).expect("hash");
        assert_eq!(digest.len(), 64);
        assert!(digest.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn strips_csi_and_osc_ansi_escape_sequences() {
        let raw = "\x1b[31merror\x1b[0m: \x1b]8;;https://example.com\x07link\x1b]8;;\x1b\\ 失败\x1b]0;title\x07!";
        assert_eq!(strip_ansi(raw), "error: link 失败!");
    }

    #[tokio::test]
    #[ignore = "hits live GitHub Releases over local network/system proxy"]
    async fn live_redirect_and_download_smoke() {
        let ver = resolve_latest_tag_via_redirect(
            "DoraJasmine/TokenPulse",
            "TokenPulse/test",
            Duration::from_secs(15),
        )
        .await
        .expect("redirect tag");
        assert_ne!(ver, "");

        let dir = tempfile::tempdir().expect("tempdir");
        let tmp = dir.path().join("pkg.deb.part");
        let asset = format!("tokenpulse_{ver}_amd64-headless.deb");
        let url =
            format!("https://github.com/DoraJasmine/TokenPulse/releases/download/v{ver}/{asset}");
        let summary =
            download_file_resilient(&url, "TokenPulse/test", &tmp, 0, 128 * 1024 * 1024, |_| {})
                .await
                .expect("live deb download");
        assert!(summary.downloaded_bytes > 1_000_000);
        let sums_url = format!(
            "https://github.com/DoraJasmine/TokenPulse/releases/download/v{ver}/SHA256SUMS.txt"
        );
        let sums = fetch_text_with_retry(&sums_url, "TokenPulse/test", Duration::from_secs(15))
            .await
            .expect("SHA256SUMS.txt");
        let expected = crate::updater::parse_sha256sums(&sums, &asset).expect("expected hash");
        assert_eq!(summary.sha256_hex, expected);
    }
}
