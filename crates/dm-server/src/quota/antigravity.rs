use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    ProviderQuota, QuotaWindow, parse_epoch_iso, pick_f64, read_cached_provider,
    write_cached_provider,
};

const SERVICE: &str = "exa.language_server_pb.LanguageServerService";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HubFile {
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    http_port: u16,
    #[serde(default)]
    https_port: u16,
    csrf_token: String,
}

struct HubCandidate {
    http_port: u16,
    https_port: u16,
    csrf_token: String,
    alive: bool,
    modified: SystemTime,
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
    let proc_dir = PathBuf::from(format!("/proc/{pid}"));
    if Path::new("/proc").is_dir() {
        proc_dir.exists()
    } else {
        true
    }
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

fn hubs(roots: &[PathBuf]) -> Vec<HubCandidate> {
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

    let mut result = Vec::new();
    for folder in folders {
        let Ok(files) = fs::read_dir(folder) else {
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
            } else if name_str.starts_with("ls_")
                && Path::new(name_str)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            {
                0
            } else {
                continue;
            };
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
            if pid == 0 {
                continue;
            }
            result.push(HubCandidate {
                http_port: hub.http_port,
                https_port: hub.https_port,
                csrf_token: hub.csrf_token,
                alive: is_pid_alive(pid),
                modified,
            });
        }
    }

    // Prefer live hub processes first, newest modified first.
    // On Windows, dead ports incur a ~2s TCP SYN retry delay, so never waste time probing
    // stale dead hub files once we know whether any hub PID is alive.
    let any_alive = result.iter().any(|h| h.alive);
    if any_alive {
        result.retain(|h| h.alive);
    }
    result.sort_by(|a, b| {
        b.alive
            .cmp(&a.alive)
            .then_with(|| b.modified.cmp(&a.modified))
    });
    if any_alive {
        result.truncate(8);
    } else {
        result.truncate(2);
    }
    result
}

async fn local_call(
    client: &reqwest::Client,
    address: &str,
    token: &str,
    method: &str,
) -> Option<Value> {
    client
        .post(format!("{address}/{SERVICE}/{method}"))
        .header("x-codeium-csrf-token", token)
        .header("Connect-Protocol-Version", "1")
        .json(&json!({}))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()
}

pub(super) async fn fetch(data_dir: &Path, roots: Vec<PathBuf>) -> ProviderQuota {
    let cache_path = data_dir.join("antigravity-quota.json");
    let mut quota = ProviderQuota {
        provider: "antigravity".to_owned(),
        tool: "antigravity".to_owned(),
        label: "Antigravity".to_owned(),
        available: false,
        reason: Some("hub_not_running".to_owned()),
        source: Some("hub-rpc".to_owned()),
        plan_type: None,
        credits_balance: None,
        account_key: "antigravity:default".to_owned(),
        fetched_at: None,
        windows: Vec::new(),
        device: "local".to_owned(),
        device_label: "本机".to_owned(),
    };
    let hubs = tokio::task::spawn_blocking(move || hubs(&roots))
        .await
        .unwrap_or_default();
    if hubs.is_empty() {
        return read_cached_provider(&cache_path, &quota.account_key).unwrap_or(quota);
    }
    // The hub uses a local self-signed certificate. Never use this client for external URLs.
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .danger_accept_invalid_certs(true)
        .connect_timeout(Duration::from_millis(800))
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return read_cached_provider(&cache_path, &quota.account_key).unwrap_or(quota);
    };
    let result = tokio::time::timeout(Duration::from_secs(6), async {
        for hub in hubs {
            for (scheme, port) in [("http", hub.http_port), ("https", hub.https_port)] {
                if port == 0 {
                    continue;
                }
                let address = format!("{scheme}://127.0.0.1:{port}");
                let (summary, status) = tokio::join!(
                    local_call(
                        &client,
                        &address,
                        &hub.csrf_token,
                        "RetrieveUserQuotaSummary"
                    ),
                    local_call(&client, &address, &hub.csrf_token, "GetUserStatus"),
                );
                let windows = summary
                    .iter()
                    .chain(status.iter())
                    .map(parse_windows)
                    .find(|w| !w.is_empty());
                if let Some(windows) = windows {
                    let plan = status
                        .as_ref()
                        .and_then(|value| {
                            value.pointer("/userStatus/userTier/name").or_else(|| {
                                value.pointer("/userStatus/planStatus/planInfo/planName")
                            })
                        })
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let account_key = status
                        .as_ref()
                        .and_then(|value| value.pointer("/userStatus/email"))
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty())
                        .map(|email| {
                            let digest = hex::encode(Sha256::digest(email.as_bytes()));
                            format!("antigravity:{}", &digest[..16])
                        });
                    return Some((windows, plan, account_key));
                }
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    if let Some((windows, plan, account_key)) = result {
        if let Some(key) = account_key {
            quota.account_key = key;
        }
        quota.windows = windows;
        quota.available = true;
        quota.reason = None;
        quota.plan_type = plan;
        quota.fetched_at = Some(Utc::now().to_rfc3339());
        write_cached_provider(&cache_path, &quota);
        quota
    } else {
        quota.reason = Some("hub_quota_unavailable".to_owned());
        read_cached_provider(&cache_path, &quota.account_key).unwrap_or(quota)
    }
}

fn classify_bucket(bucket: &Value, group_name: &str) -> (String, String) {
    let id = bucket["bucketId"].as_str().unwrap_or_default().trim();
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
    let remaining = pick_f64(value, &["remainingFraction"])?;
    Some(QuotaWindow {
        kind,
        label,
        used_percent: (1.0 - remaining.clamp(0.0, 1.0)) * 100.0,
        resets_at: parse_epoch_iso(value.get("resetTime")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
