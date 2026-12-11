use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{ProviderQuota, QuotaWindow, parse_epoch_iso, pick_f64};

const SERVICE: &str = "exa.language_server_pb.LanguageServerService";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hub {
    #[serde(default)]
    http_port: u16,
    #[serde(default)]
    https_port: u16,
    csrf_token: String,
}

fn hubs(roots: &[PathBuf]) -> Vec<Hub> {
    let mut folders = BTreeSet::new();
    for root in roots {
        // A WSL hub record may point to an unrelated port on this host.
        if root.to_string_lossy().starts_with(r"\\") {
            continue;
        }
        folders.insert(root.join("daemon"));
        folders.insert(root.join("antigravity").join("daemon"));
    }
    let mut result = Vec::new();
    for folder in folders {
        let Ok(files) = fs::read_dir(folder) else {
            continue;
        };
        for entry in files.flatten() {
            let name = entry.file_name();
            let Some(pid) = name
                .to_str()
                .and_then(|n| n.strip_prefix("hub_"))
                .and_then(|n| n.strip_suffix(".json"))
            else {
                continue;
            };
            if pid.parse::<u32>().is_err() {
                continue;
            }
            if let Some(hub) = fs::read(entry.path())
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Hub>(&bytes).ok())
            {
                if !hub.csrf_token.trim().is_empty() && (hub.http_port != 0 || hub.https_port != 0)
                {
                    result.push(hub);
                }
            }
            if result.len() == 8 {
                return result;
            }
        }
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

pub(super) async fn fetch(roots: Vec<PathBuf>) -> ProviderQuota {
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
    };
    let hubs = tokio::task::spawn_blocking(move || hubs(&roots))
        .await
        .unwrap_or_default();
    if hubs.is_empty() {
        return quota;
    }
    // The hub uses a local self-signed certificate. Never use this client for external URLs.
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .danger_accept_invalid_certs(true)
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return quota;
    };
    let result = tokio::time::timeout(Duration::from_secs(4), async {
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
                    return Some((windows, plan));
                }
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    if let Some((windows, plan)) = result {
        quota.windows = windows;
        quota.available = true;
        quota.reason = None;
        quota.plan_type = plan;
        quota.fetched_at = Some(Utc::now().to_rfc3339());
    } else {
        quota.reason = Some("hub_quota_unavailable".to_owned());
    }
    quota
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
                    let id = bucket["bucketId"].as_str().unwrap_or_default().trim();
                    let raw = bucket["window"].as_str().unwrap_or(id);
                    let period = raw.rsplit(['-', '_']).next().unwrap_or(raw);
                    let label = match period {
                        "5h" => "5 小时",
                        "daily" | "1d" => "每日",
                        "weekly" | "7d" => "每周",
                        _ => bucket["displayName"].as_str().unwrap_or(raw),
                    };
                    let label = if name.is_empty() {
                        label.to_owned()
                    } else {
                        format!("{name} · {label}")
                    };
                    let kind = if id.is_empty() {
                        format!("bucket:{label}")
                    } else {
                        format!("bucket:{id}")
                    };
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
