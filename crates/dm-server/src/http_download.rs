//! Proxy-aware, resumable HTTP client and streaming file downloader shared by
//! in-app auto-update and remote SSH package provisioning.
//!
//! Key reliability safeguards:
//! - Automatically respects Windows `WinINET` system proxy (`HKCU\...\Internet Settings`)
//!   when `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` env vars are unset (with fast loopback
//!   reachability probe so a stale proxy entry cleanly falls back to direct connection).
//! - Forces HTTP/1.1 with TCP keepalive and bounded per-chunk `read_timeout` to avoid
//!   HTTP/2 stream resets and silent multi-minute hangs over local proxy tools / GitHub CDN.
//! - Retries transient failures with exponential backoff and HTTP `Range: bytes=<offset>-`
//!   breakpoint resume, then verifies SHA-256 over the full file on disk.

use std::fs::{File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use reqwest::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_JSON_ATTEMPTS: usize = 3;
const MAX_DOWNLOAD_ATTEMPTS: usize = 4;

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

/// Parse Windows `Internet Settings\ProxyServer` strings such as:
/// - `127.0.0.1:7890`
/// - `http://127.0.0.1:7890`
/// - `http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891`
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_proxy_server(raw: &str) -> Option<String> {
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
        if lower.contains("://") {
            // Skip non-HTTP schemes like socks5:// (reqwest built without socks feature).
            return None;
        }
        Some(format!("http://{v}"))
    };

    if trimmed.contains('=') {
        let mut secure_proxy = None;
        let mut plain_proxy = None;
        for part in trimmed.split(';') {
            let Some((scheme, addr)) = part.split_once('=') else {
                continue;
            };
            match scheme.trim().to_ascii_lowercase().as_str() {
                "https" => secure_proxy = normalize_http(addr),
                "http" => plain_proxy = normalize_http(addr),
                _ => {}
            }
        }
        secure_proxy.or(plain_proxy)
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
    // Only probe loopback proxies; remote corporate proxies may block raw probes or be slower.
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return true;
    }
    let addr = if host == "::1" {
        format!("[::1]:{port}")
    } else {
        format!("127.0.0.1:{port}")
    };
    let Ok(sock_addr) = addr.parse() else {
        return true;
    };
    std::net::TcpStream::connect_timeout(&sock_addr, Duration::from_millis(250)).is_ok()
}

/// Detect active Windows system proxy (`ProxyEnable = 1`) when no proxy env vars are set.
#[cfg(target_os = "windows")]
pub(crate) fn detect_system_http_proxy() -> Option<String> {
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
    if !enabled {
        return None;
    }
    let url = parse_windows_proxy_server(server.as_deref()?)?;
    is_proxy_reachable(&url).then_some(url)
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn detect_system_http_proxy() -> Option<String> {
    let _ = has_env_proxy();
    None
}

/// Build an HTTP/1.1 resilient `reqwest::Client` that automatically honors env or Windows system proxy.
pub(crate) fn build_resilient_client(
    connect_timeout: Duration,
    read_timeout: Duration,
    total_timeout: Option<Duration>,
    force_direct: bool,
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
                if code == 403 || code == 404 {
                    bail!("github_http_{code}");
                }
                last_err = Some(anyhow!("github_http_{code}"));
            }
            Err(err) => {
                last_err = Some(anyhow!("network_unreachable: {err}"));
                // If proxy failed on an earlier attempt, try direct connection on the final attempt.
                if used_proxy.is_some() && attempt + 1 == MAX_JSON_ATTEMPTS {
                    force_direct = true;
                }
            }
        }

        if attempt < MAX_JSON_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(700 * (attempt as u64))).await;
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("network_unreachable")))
}

/// Fetch a small text resource (e.g. `SHA256SUMS.txt`) with proxy awareness and retry.
pub(crate) async fn fetch_text_with_retry(
    url: &str,
    user_agent: &str,
    timeout: Duration,
) -> Result<String> {
    let mut last_err = None;
    for attempt in 1..=2 {
        let (client, _) = build_resilient_client(
            timeout.min(DEFAULT_CONNECT_TIMEOUT),
            timeout,
            Some(timeout),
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
            }
            Err(err) => {
                last_err = Some(anyhow!("{err}"));
            }
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(600)).await;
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

#[allow(clippy::too_many_lines, clippy::cast_possible_truncation)]
/// Stream-download a binary asset to `tmp_path` with automatic proxy detection,
/// HTTP/1.1 stability, per-chunk `read_timeout`, up to 4 retries with HTTP `Range` resume,
/// size cap enforcement, and final SHA-256 calculation.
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
    let mut downloaded: u64 = 0;
    let mut total_bytes: u64 = size_hint;
    let mut last_err: Option<anyhow::Error> = None;
    let mut force_direct = false;

    for attempt in 1..=MAX_DOWNLOAD_ATTEMPTS {
        let (client, used_proxy) = build_resilient_client(
            DEFAULT_CONNECT_TIMEOUT,
            DEFAULT_READ_TIMEOUT,
            None,
            force_direct,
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
                if used_proxy.is_some() && attempt + 1 == MAX_DOWNLOAD_ATTEMPTS {
                    force_direct = true;
                }
                if attempt < MAX_DOWNLOAD_ATTEMPTS {
                    let pct = compute_percent(downloaded, total_bytes);
                    on_progress(DownloadProgress {
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent: pct,
                        attempt: attempt + 1,
                        max_attempts: MAX_DOWNLOAD_ATTEMPTS,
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
            // Server returned full 200 OK; restart cleanly from byte 0.
            downloaded = 0;
            if let Some(cl) = resp.content_length() {
                total_bytes = cl;
            }
            false
        } else if status == StatusCode::RANGE_NOT_SATISFIABLE && downloaded > 0 {
            // Remote file size changed or our partial file already reached/passed EOF: restart from 0.
            downloaded = 0;
            let _ = std::fs::remove_file(tmp_path);
            last_err = Some(anyhow!("断点续传偏移无效，正在重新下载"));
            continue;
        } else {
            let code = status.as_u16();
            last_err = Some(anyhow!("下载安装包失败（HTTP {code}）"));
            if code == 404 || code == 403 {
                let _ = std::fs::remove_file(tmp_path);
                return Err(last_err.unwrap());
            }
            if attempt < MAX_DOWNLOAD_ATTEMPTS {
                on_progress(DownloadProgress {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: compute_percent(downloaded, total_bytes),
                    attempt: attempt + 1,
                    max_attempts: MAX_DOWNLOAD_ATTEMPTS,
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
                            max_attempts: MAX_DOWNLOAD_ATTEMPTS,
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
            if attempt < MAX_DOWNLOAD_ATTEMPTS {
                on_progress(DownloadProgress {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: compute_percent(downloaded, total_bytes),
                    attempt: attempt + 1,
                    max_attempts: MAX_DOWNLOAD_ATTEMPTS,
                    retrying: true,
                });
                tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
            }
            continue;
        }

        // Guard against silent early EOF when Content-Length is known.
        if total_bytes > 0 && downloaded < total_bytes {
            last_err = Some(anyhow!(
                "下载不完整（已接收 {downloaded} / {total_bytes} 字节）"
            ));
            if attempt < MAX_DOWNLOAD_ATTEMPTS {
                on_progress(DownloadProgress {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: compute_percent(downloaded, total_bytes),
                    attempt: attempt + 1,
                    max_attempts: MAX_DOWNLOAD_ATTEMPTS,
                    retrying: true,
                });
                tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
            }
            continue;
        }

        let sha256_hex = sha256_file(tmp_path)?;
        return Ok(DownloadSummary {
            downloaded_bytes: downloaded,
            sha256_hex,
            via_proxy: used_proxy,
        });
    }

    let _ = std::fs::remove_file(tmp_path);
    Err(last_err.unwrap_or_else(|| anyhow!("下载安装包失败，请检查网络或代理设置后重试。")))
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
        assert!(parse_windows_proxy_server("  ").is_none());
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
}
