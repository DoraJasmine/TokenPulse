use std::{fs, path::Path, time::Duration};

use anyhow::{Context, Result};
use serde_json::{Value, json};

use crate::{LocalServer, usage::Options};

async fn test_server(parent: &Path, name: &str, input: u32) -> Result<LocalServer> {
    let home = parent.join(name).join("codex");
    let sessions = home.join("sessions");
    fs::create_dir_all(&sessions)?;
    let now = chrono::Utc::now().to_rfc3339();
    let workspace_path = parent.join(format!("private-project-{name}"));
    fs::create_dir_all(&workspace_path)?;
    let lines = [
        json!({"type":"session_meta","timestamp":now,"payload":{"id":name,"cwd":workspace_path}}),
        json!({"type":"turn_context","payload":{"turn_id":"turn-1","model":"gpt-5.2","cwd":workspace_path}}),
        json!({"type":"token_usage_record","timestamp":now,"payload":{
            "response_id":"request-1","session_id":name,"turn_id":"turn-1","usage":{"input_tokens":input},
        }}),
    ];
    fs::write(
        sessions.join("rollout.jsonl"),
        format!("{}\n{}\n{}\n", lines[0], lines[1], lines[2]),
    )?;
    let server = LocalServer::start_with(
        0,
        Options {
            data_dir: parent.join(name).join("data"),
            sources: dm_collect::SOURCES
                .iter()
                .map(|source| {
                    let home = parent.join(name).join(source.tool.id());
                    (source.tool, dm_collect::Locations::new(home))
                })
                .collect(),
            legacy_db: None,
            pricing: None,
            include_wsl: false,
            wsl_distros: Vec::new(),
            scan_interval_sec: 300,
            path_settings: None,
        },
    )
    .await?;
    let client = reqwest::Client::new();
    wait_for(|| async {
        let body = get(&client, &server, "/api/usage/query").await?;
        Ok((body["totals"]["totalTokens"] == input).then_some(()))
    })
    .await?;
    Ok(server)
}

async fn get(client: &reqwest::Client, server: &LocalServer, path: &str) -> Result<Value> {
    Ok(client
        .get(format!("{}{path}", server.url()))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

async fn configure(
    client: &reqwest::Client,
    server: &LocalServer,
    root: &Path,
    name: &str,
    strict: bool,
) -> Result<()> {
    let response = client
        .put(format!("{}/api/sync/settings", server.url()))
        .json(&json!({
            "enabled": true, "backend": "local", "deviceName": name, "syncIntervalSec": 86400,
            "local": {"path": root}, "webdav": {"url": "", "username": ""}, "ssh": {},
            "workspaceSecret": "test workspace secret",
            "privacy": {
                "preset": if strict { "strict" } else { "standard" },
                // A strict preset must still win over an unsafe client payload.
                "shareUsage": true, "shareRequestDetails": true, "shareQuotas": true,
                "shareToolPaths": true, "workspaceMode": "auto",
            },
        }))
        .send()
        .await?;
    response.error_for_status()?;
    Ok(())
}

async fn wait_for<T, F, Fut>(mut attempt: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<Option<T>>>,
{
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            if let Some(value) = attempt().await? {
                return Ok(value);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("timed out waiting for fixture state")?
}

async fn trigger(client: &reqwest::Client, server: &LocalServer) -> Result<Value> {
    let before = get(client, server, "/api/sync").await?["lastAttemptAt"].clone();
    let result = client
        .post(format!("{}/api/sync", server.url()))
        .send()
        .await?;
    result.error_for_status()?;
    wait_for(|| async {
        let next = get(client, server, "/api/sync").await?;
        Ok((next["running"] == false && next["lastAttemptAt"] != before).then_some(next))
    })
    .await
}

#[tokio::test]
async fn local_sync_merges_independent_devices_and_keeps_cache_offline() -> Result<()> {
    let fixture = tempfile::tempdir()?;
    let root = fixture.path();
    let share = root.join("mounted-share");
    fs::create_dir(&share)?;
    let alice = test_server(root, "alice", 100).await?;
    let bob = test_server(root, "bob", 300).await?;
    let client = reqwest::Client::new();
    configure(&client, &alice, &share, "alice", false).await?;
    configure(&client, &bob, &share, "bob", true).await?;
    assert_eq!(trigger(&client, &alice).await?["error"], Value::Null);
    assert_eq!(trigger(&client, &bob).await?["error"], Value::Null);
    let status = trigger(&client, &alice).await?;
    assert_eq!(status["error"], Value::Null);
    assert_eq!(status["peers"][0]["label"], "bob");
    assert_eq!(status["settings"]["hasWorkspaceSecret"], true);
    assert!(!status.to_string().contains("test workspace secret"));

    let shared_root = share.join("ai-usage-monitor");
    let encrypted = fs::read_to_string(shared_root.join("alice.json"))?;
    assert!(!encrypted.contains("private-project-alice"));
    assert!(!encrypted.contains("test workspace secret"));
    assert!(encrypted.contains("\"v1."));
    let exported = fs::read_to_string(shared_root.join("bob.json"))?;
    assert!(!exported.contains("private-project-bob"));
    assert!(!exported.contains("test workspace secret"));
    let strict: Value = serde_json::from_str(&exported)?;
    assert_eq!(strict["version"], 7);
    assert!(strict["requests"].as_array().is_none_or(Vec::is_empty));
    assert!(
        strict["wsNames"]
            .as_object()
            .is_none_or(serde_json::Map::is_empty)
    );
    assert!(
        strict["codexQuota"].is_null() && strict["quotas"].as_array().is_none_or(Vec::is_empty)
    );

    let id = status["peers"][0]["id"]
        .as_str()
        .context("missing peer id")?;
    let merged = get(&client, &alice, "/api/usage/query?device=all").await?;
    let peer = get(&client, &alice, &format!("/api/usage/query?device={id}")).await?;
    let local = get(&client, &alice, "/api/usage/query?device=local").await?;
    assert_eq!(merged["totals"]["totalTokens"], 400);
    assert_eq!(peer["totals"]["totalTokens"], 300);
    assert_eq!(local["totals"]["totalTokens"], 100);
    let named = get(&client, &alice, "/api/usage/meta").await?;
    assert_eq!(named["devices"][1]["id"], id);
    assert_eq!(
        get(&client, &alice, "/api/usage/records?device=all").await?["total"],
        1
    );
    assert_eq!(
        get(&client, &alice, &format!("/api/usage/records?device={id}")).await?["total"],
        0
    );

    fs::rename(&share, root.join("unmounted-share"))?;
    let failed = trigger(&client, &alice).await?;
    assert_eq!(failed["error"], "sync_connection_failed");
    assert_eq!(failed["lastSync"], status["lastSync"]);
    assert_eq!(
        get(&client, &alice, "/api/usage/query?device=all").await?["totals"]["totalTokens"],
        400
    );
    alice.stop().await?;
    bob.stop().await?;
    Ok(())
}
