use std::{fs, path::Path, time::Duration};

use anyhow::{Context, Result};
use serde_json::{Value, json};

use crate::{LocalServer, usage::Options};

#[test]
fn peer_ttft_uses_sample_counts_and_ignores_legacy_sums() -> Result<()> {
    use std::sync::Arc;

    let day = "2026-12-08";
    let decode = |cell: &Value| {
        super::summary::decode(&serde_json::to_vec(&json!({
            "version": 7, "device": "remote",
            "days": { (day): { "codex": { "gpt-5": cell } } },
            "wsDaily": { (day): { "codex": { "aaaaaaaaaaaaaaaa": cell } } },
        }))?)
    };
    let filter = dm_store::Filter::default();
    let current = decode(&json!({"i": 10, "req": 5, "ft": 500, "fc": 2, "fa": 2}))?;
    let legacy = decode(&json!({"i": 10, "req": 5, "ft": 900}))?;
    assert_eq!(current.rows(&filter, "")[0].ttft, Some((500, 2, 2)));
    assert_eq!(legacy.rows(&filter, "")[0].ttft, None);
    assert_eq!(
        current.ccswitch_daily_rows(1.0)[0].first_token_ms,
        Some(250)
    );
    assert_eq!(legacy.ccswitch_daily_rows(1.0)[0].first_token_ms, Some(180));
    assert!(decode(&json!({"i": 1, "fc": -1})).is_err());
    assert!(decode(&json!({"i": 1, "fa": -1})).is_err());
    let details = super::summary::decode(&serde_json::to_vec(&json!({
        "version": 7, "device": "detail",
        "requests": [
            {"t": 1_797_465_600_000_i64, "l": "codex", "m": "gpt-5", "iv": 1, "ft": 100, "ta": true},
            {"t": 1_797_465_600_001_i64, "l": "codex", "m": "gpt-5", "iv": 1, "ft": 600_001}
        ]
    }))?)?;
    let rows = details.rows(&filter, "");
    assert!(rows[0].record.metadata.ttft_approx);
    assert_eq!(rows[0].ttft, Some((100, 1, 1)));
    assert_eq!(rows[1].ttft, None);

    let view = super::PeerView {
        summaries: Arc::from([Arc::new(current), Arc::new(legacy), Arc::new(details)]),
        device: Some("all".into()),
        secret: String::new(),
        peer_secrets: std::collections::HashMap::new(),
        hidden: Vec::new(),
        generation: 0,
    };
    let mut usage = dm_store::Usage::default();
    view.aggregate(
        &filter,
        &dm_core::PriceSettings::default(),
        &mut usage,
        None,
    );
    assert_eq!(usage.totals.requests, 12);
    assert_eq!(usage.totals.ttft_count, 3);
    assert_eq!(usage.totals.avg_ttft_ms(), Some(200));
    assert!(usage.totals.avg_ttft_approx());
    let (_, workspace) = usage.workspaces.values().next().context("workspace")?;
    assert_eq!(workspace.avg_ttft_ms(), Some(250));
    assert_eq!(workspace.ttft_count, 2);
    Ok(())
}

fn http_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().no_proxy().build()?)
}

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
            skip_synced_distros: true,
            scan_interval_sec: 300,
            path_settings: None,
        },
    )
    .await?;
    let client = http_client()?;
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
    let client = http_client()?;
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

async fn start_wsl_and_local_server(root: &Path) -> Result<LocalServer> {
    let now = chrono::Utc::now().to_rfc3339();
    let win_codex = root.join("alice").join("codex");
    let wsl_codex = root.join("alice").join("wsl-codex");
    for (dir, id, tokens) in [(&win_codex, "win-1", 100), (&wsl_codex, "wsl-1", 200)] {
        fs::create_dir_all(dir.join("sessions"))?;
        let ws = root.join("proj");
        fs::create_dir_all(&ws)?;
        let lines = [
            json!({"type":"session_meta","timestamp":now,"payload":{"id":id,"cwd":ws}}),
            json!({"type":"turn_context","payload":{"turn_id":"t1","model":"gpt-5.2","cwd":ws}}),
            json!({"type":"token_usage_record","timestamp":now,"payload":{
                "response_id":id,"session_id":id,"turn_id":"t1","usage":{"input_tokens":tokens},
            }}),
        ];
        fs::write(
            dir.join("sessions/rollout.jsonl"),
            format!("{}\n{}\n{}\n", lines[0], lines[1], lines[2]),
        )?;
    }
    let mut sources: std::collections::BTreeMap<dm_core::Tool, dm_collect::Locations> =
        dm_collect::SOURCES
            .iter()
            .map(|s| {
                (
                    s.tool,
                    dm_collect::Locations::new(root.join("alice").join(s.tool.id())),
                )
            })
            .collect();
    sources.insert(
        dm_core::Tool::Codex,
        dm_collect::Locations {
            homes: vec![win_codex, wsl_codex],
            account_cache: None,
            device_ids: vec![String::new(), "wsl:Ubuntu:u1".to_owned()],
        },
    );
    let server = LocalServer::start_with(
        0,
        Options {
            data_dir: root.join("alice").join("data"),
            sources,
            legacy_db: None,
            pricing: None,
            include_wsl: false,
            wsl_distros: Vec::new(),
            skip_synced_distros: true,
            scan_interval_sec: 300,
            path_settings: None,
        },
    )
    .await?;
    let client = http_client()?;
    wait_for(|| async {
        let body = get(&client, &server, "/api/usage/query").await?;
        Ok((body["totals"]["totalTokens"] == 300).then_some(()))
    })
    .await?;
    Ok(server)
}

async fn assert_total(
    client: &reqwest::Client,
    server: &LocalServer,
    query: &str,
    expected: i64,
) -> Result<()> {
    let body = get(client, server, query).await?;
    assert_eq!(body["totals"]["totalTokens"], expected, "query: {query}");
    Ok(())
}

async fn setup_alice_with_wsl_and_bob(
    root: &Path,
) -> Result<(LocalServer, LocalServer, reqwest::Client, String)> {
    let share = root.join("share");
    fs::create_dir_all(&share)?;
    let alice = start_wsl_and_local_server(root).await?;
    let bob = test_server(root, "bob", 400).await?;
    let client = http_client()?;
    configure(&client, &alice, &share, "alice", false).await?;
    configure(&client, &bob, &share, "bob", false).await?;
    assert_eq!(trigger(&client, &bob).await?["error"], Value::Null);
    let status = trigger(&client, &alice).await?;
    let peer_id = status["peers"][0]["id"]
        .as_str()
        .context("peer id")?
        .to_owned();
    Ok((alice, bob, client, peer_id))
}

#[tokio::test]
async fn multi_device_query_filters_accurately() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (alice, bob, client, peer_id) = setup_alice_with_wsl_and_bob(root.path()).await?;

    assert_total(&client, &alice, "/api/usage/query?device=local", 100).await?;
    assert_total(
        &client,
        &alice,
        "/api/usage/query?device=wsl:Ubuntu:u1",
        200,
    )
    .await?;
    assert_total(
        &client,
        &alice,
        &format!("/api/usage/query?device={peer_id}"),
        400,
    )
    .await?;
    assert_total(
        &client,
        &alice,
        "/api/usage/query?device=local,wsl:Ubuntu:u1",
        300,
    )
    .await?;
    assert_total(
        &client,
        &alice,
        &format!("/api/usage/query?device=local,{peer_id}"),
        500,
    )
    .await?;
    assert_total(
        &client,
        &alice,
        &format!("/api/usage/query?device=wsl:Ubuntu:u1,{peer_id}"),
        600,
    )
    .await?;
    assert_total(&client, &alice, "/api/usage/query?device=all", 700).await?;
    assert_total(&client, &alice, "/api/usage/query?device=unknown-dev", 0).await?;

    // Offline recorded WSL device must appear in /api/usage/meta.devices even when includeWsl=false.
    let meta = get(&client, &alice, "/api/usage/meta").await?;
    let meta_ids: Vec<&str> = meta["devices"]
        .as_array()
        .context("devices array")?
        .iter()
        .filter_map(|d| d["id"].as_str())
        .collect();
    assert!(meta_ids.contains(&"local"));
    assert!(meta_ids.contains(&"wsl:Ubuntu:u1"));
    assert!(meta_ids.contains(&peer_id.as_str()));

    alice.stop().await?;
    bob.stop().await?;
    Ok(())
}

#[tokio::test]
async fn hidden_tools_respect_device_scope_and_explicit_override() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (alice, bob, client, peer_id) = setup_alice_with_wsl_and_bob(root.path()).await?;

    for (hidden, checks) in [
        (
            vec!["local:codex".to_owned()],
            vec![
                ("/api/usage/query?device=local".to_owned(), 0),
                ("/api/usage/query?device=wsl:Ubuntu:u1".to_owned(), 200),
                (format!("/api/usage/query?device={peer_id}"), 400),
                ("/api/usage/query?device=all".to_owned(), 600),
                ("/api/usage/query?device=all&tool=codex".to_owned(), 700),
            ],
        ),
        (
            vec![format!("{peer_id}:codex")],
            vec![
                (format!("/api/usage/query?device={peer_id}"), 0),
                (format!("/api/usage/query?device={peer_id}&tool=codex"), 400),
            ],
        ),
        (
            vec!["wsl:Ubuntu:u1:codex".to_owned()],
            vec![
                ("/api/usage/query?device=wsl:Ubuntu:u1".to_owned(), 0),
                ("/api/usage/query?device=local".to_owned(), 100),
                ("/api/usage/query?device=all".to_owned(), 500),
                (
                    "/api/usage/query?device=wsl:Ubuntu:u1&tool=codex".to_owned(),
                    200,
                ),
            ],
        ),
    ] {
        client
            .put(format!("{}/api/settings/ui", alice.url()))
            .json(&json!({"hiddenTools": hidden, "workspaceAliases": {}}))
            .send()
            .await?
            .error_for_status()?;
        for (query, expected) in checks {
            assert_total(&client, &alice, &query, expected).await?;
        }
    }

    alice.stop().await?;
    bob.stop().await?;
    Ok(())
}

#[tokio::test]
async fn peer_coverage_distinguishes_complete_and_aggregate_only_windows() -> Result<()> {
    let root = tempfile::tempdir()?;
    let share = root.path().join("share");
    fs::create_dir_all(&share)?;
    let alice = test_server(root.path(), "alice", 100).await?;
    let bob_std = test_server(root.path(), "bob-std", 250).await?;
    let carol_strict = test_server(root.path(), "carol-strict", 350).await?;
    let client = http_client()?;
    configure(&client, &alice, &share, "alice", false).await?;
    configure(&client, &bob_std, &share, "bob-std", false).await?;
    configure(&client, &carol_strict, &share, "carol-strict", true).await?;
    assert_eq!(trigger(&client, &bob_std).await?["error"], Value::Null);
    assert_eq!(trigger(&client, &carol_strict).await?["error"], Value::Null);
    let status = trigger(&client, &alice).await?;
    let peers = status["peers"].as_array().context("peers array")?;
    let std_id = peers
        .iter()
        .find(|p| p["label"] == "bob-std")
        .and_then(|p| p["id"].as_str())
        .context("bob-std id")?
        .to_owned();
    let strict_id = peers
        .iter()
        .find(|p| p["label"] == "carol-strict")
        .and_then(|p| p["id"].as_str())
        .context("carol-strict id")?
        .to_owned();

    // Standard peer has full today detail -> complete coverage, not hourly limited.
    let std_today = get(
        &client,
        &alice,
        &format!("/api/usage/query?range=today&device={std_id}"),
    )
    .await?;
    assert_eq!(std_today["totals"]["totalTokens"], 250);
    assert_eq!(std_today["coverage"]["status"], "complete");
    assert_eq!(std_today["peerHourlyLimited"], false);

    // Strict peer has only daily aggregate -> aggregate_only on today & 24h, and 24h trend stays 0.
    let strict_today = get(
        &client,
        &alice,
        &format!("/api/usage/query?range=today&device={strict_id}"),
    )
    .await?;
    assert_eq!(strict_today["totals"]["totalTokens"], 350);
    assert_eq!(strict_today["coverage"]["status"], "aggregate_only");
    assert_eq!(strict_today["peerHourlyLimited"], true);

    let strict_24h = get(
        &client,
        &alice,
        &format!("/api/usage/query?range=24h&device={strict_id}"),
    )
    .await?;
    assert_eq!(strict_24h["totals"]["totalTokens"], 0);
    assert_eq!(strict_24h["coverage"]["status"], "aggregate_only");
    assert_eq!(strict_24h["peerHourlyLimited"], true);
    let trend_sum: i64 = strict_24h["trend"]["byTool"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|s| s["values"].as_array().into_iter().flatten())
        .filter_map(Value::as_i64)
        .sum();
    assert_eq!(trend_sum, 0);

    // Mixing standard + strict peers on today yields partial_requests.
    let mixed_today = get(&client, &alice, "/api/usage/query?range=today&device=all").await?;
    assert_eq!(mixed_today["totals"]["totalTokens"], 700);
    assert_eq!(mixed_today["coverage"]["status"], "partial_requests");
    assert_eq!(mixed_today["peerHourlyLimited"], true);

    alice.stop().await?;
    bob_std.stop().await?;
    carol_strict.stop().await?;
    Ok(())
}

#[tokio::test]
async fn remote_summary_auto_encrypts_and_decrypts_workspace_paths_via_peer_token() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let remote = test_server(dir.path(), "wsl", 150).await?;
    let local_dir = dir.path().join("local-data");
    fs::create_dir_all(&local_dir)?;

    crate::app_settings::AppSettings::update_in_dir(remote.data_dir(), |remote_app| {
        remote_app.sync.device_name = "wsl".to_owned();
        remote_app.sync.session_node.token = "tp-shared-pair-secret-0123456789abcdef".to_owned();
        Ok(())
    })?;

    let summary = super::build_remote_summary(&remote.usage, remote.data_dir())?;
    let wire = serde_json::to_value(&summary)?;
    let ws_keys = wire["wsKeys"].as_object().context("encrypted wsKeys map")?;
    assert!(
        !ws_keys.is_empty(),
        "wsKeys must be AES-256-GCM encrypted using session_node.token"
    );
    for cipher in ws_keys.values().filter_map(Value::as_str) {
        assert!(!cipher.contains("private-project-wsl"));
    }

    crate::app_settings::AppSettings::update_in_dir(&local_dir, |local_app| {
        local_app
            .sync
            .session_peers
            .push(crate::app_settings::SessionPeerEntry {
                device: "wsl".to_owned(),
                base_url: "http://127.0.0.1:3848".to_owned(),
                token: "tp-shared-pair-secret-0123456789abcdef".to_owned(),
                enabled: true,
                ssh_tunnel: None,
                ssh_target: None,
            });
        Ok(())
    })?;

    let cache = super::PeerCache::open(&local_dir);
    cache.upsert_remote_peer(&local_dir, "wsl", summary)?;
    let visibility = crate::device_visibility::DeviceVisibility::load(
        &crate::app_settings::AppSettings::load_from_dir(&local_dir)?,
        &local_dir,
        Some(&cache),
        Vec::new(),
        Vec::new(),
    );
    let view = super::PeerView::load(&cache, &local_dir, Some("all"), Vec::new(), &visibility);
    let mut usage = dm_store::Usage::default();
    let _ = view.aggregate(
        &dm_store::Filter::default(),
        &dm_core::PriceSettings::default(),
        &mut usage,
        None,
    );
    let expected_path = dir.path().join("private-project-wsl");
    let expected_str = expected_path.to_string_lossy();
    assert!(
        usage.workspaces.keys().any(|k| k == expected_str.as_ref()),
        "remote workspace path must decrypt back to original path via peer token"
    );
    remote.stop().await?;
    Ok(())
}

async fn patch_device(
    client: &reqwest::Client,
    server: &LocalServer,
    payload: Value,
) -> Result<Value> {
    Ok(client
        .patch(format!("{}/api/remote-node/peer-state", server.url()))
        .json(&payload)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tokio::test]
async fn device_visibility_keeps_history_and_filters_hidden_aliases_before_aggregation()
-> Result<()> {
    let root = tempfile::tempdir()?;
    let (alice, bob, client, peer_id) = setup_alice_with_wsl_and_bob(root.path()).await?;
    let data_dir = alice.data_dir();
    crate::app_settings::AppSettings::update_in_dir(data_dir, |app| {
        app.sync
            .session_peers
            .push(crate::app_settings::SessionPeerEntry {
                device: "bob".into(),
                base_url: "http://127.0.0.1:1".into(),
                ..Default::default()
            });
        Ok(())
    })?;
    let status = patch_device(&client, &alice, json!({"device":"bob","enabled":false})).await?;
    assert_eq!(status["peers"][0]["visible"], true);
    assert_eq!(status["peers"][0]["enabled"], false);
    assert_total(&client, &alice, "/api/usage/query?device=all", 500).await?;
    let status = patch_device(&client, &alice, json!({"device":"bob","visible":false})).await?;
    assert_eq!(status["peers"][0]["visible"], false);
    assert_eq!(status["peers"][0]["enabled"], false);
    let settings = get(&client, &alice, "/api/settings").await?;
    assert!(
        settings["app"]["hiddenDevices"][0]
            .as_str()
            .is_some_and(|v| v.starts_with("id:"))
    );
    let meta = get(&client, &alice, "/api/usage/meta").await?;
    assert_eq!(meta["devices"].as_array().context("devices")?.len(), 1);
    assert_total(&client, &alice, "/api/usage/query?device=all", 100).await?;
    assert_total(&client, &alice, "/api/usage/query?device=wsl:Ubuntu:u1", 0).await?;
    assert_total(
        &client,
        &alice,
        &format!("/api/usage/query?device={peer_id}"),
        0,
    )
    .await?;
    let quota = get(&client, &alice, "/api/quota").await?;
    assert_eq!(quota["devices"].as_array().context("devices")?.len(), 1);
    let visible = patch_device(&client, &alice, json!({"device":"bob","visible":true})).await?;
    assert_eq!(visible["peers"][0]["visible"], true);
    assert_eq!(visible["peers"][0]["enabled"], false);
    assert_total(
        &client,
        &alice,
        &format!("/api/usage/query?device={peer_id}"),
        400,
    )
    .await?;
    alice.stop().await?;
    bob.stop().await?;
    Ok(())
}

#[tokio::test]
async fn device_visibility_hides_offline_wsl_and_directory_peers_atomically() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (alice, bob, client, _) = setup_alice_with_wsl_and_bob(root.path()).await?;
    let (a, b) = tokio::join!(
        patch_device(
            &client,
            &alice,
            json!({"device":"wsl:ubuntu","visible":false})
        ),
        patch_device(
            &client,
            &alice,
            json!({"device":"peer:bob","visible":false})
        )
    );
    a?;
    b?;
    let status = get(&client, &alice, "/api/remote-node").await?;
    let others = status["otherDevices"].as_array().context("other devices")?;
    assert!(
        others
            .iter()
            .any(|d| d["device"] == "wsl:ubuntu" && d["visible"] == false)
    );
    assert!(
        others
            .iter()
            .any(|d| d["device"] == "peer:bob" && d["visible"] == false)
    );
    assert_total(&client, &alice, "/api/usage/query?device=wsl:Ubuntu:u1", 0).await?;
    assert_total(&client, &alice, "/api/usage/query?device=all", 100).await?;
    let (_, peer_rows, _) = crate::ccswitch::collect_usage_rows_for_bridge(
        alice.data_dir(),
        alice.usage.query(),
        false,
    )?;
    assert_eq!(peer_rows, 0);
    patch_device(
        &client,
        &alice,
        json!({"device":"wsl:ubuntu","visible":true}),
    )
    .await?;
    assert_total(&client, &alice, "/api/usage/query?device=all", 300).await?;
    alice.stop().await?;
    bob.stop().await?;
    Ok(())
}

#[tokio::test]
async fn consumption_reuses_priced_usage_but_sees_new_samples_and_device_filters() -> Result<()> {
    let root = tempfile::tempdir()?;
    let server = test_server(root.path(), "quota", 1234).await?;
    let client = http_client()?;
    let key = "openai:1111222233334444";
    let now = chrono::Utc::now();
    let add = |minutes, used_percent, device: &str| {
        crate::quota::append_sample(
            server.data_dir(),
            &crate::quota::estimator::QuotaSample {
                provider: "openai".into(),
                account_key: key.into(),
                window: "session".into(),
                sampled_at: (now - chrono::Duration::minutes(minutes)).to_rfc3339(),
                used_percent,
                resets_at: None,
                source: "auto".into(),
                device: Some(device.into()),
                capture_source: Some("wham".into()),
                identity_kind: Some("verified-account".into()),
            },
        )
    };
    add(3, 10.0, "local")?;
    add(2, 15.0, "local")?;
    let path = format!("/api/quota/consumption?range=24h&accountKey={key}");
    for _ in 0..2 {
        let response = get(&client, &server, &path).await?;
        let item = &response["items"][0];
        assert_eq!(item["usageTokens"], 1234);
        assert_eq!(item["deltaPercent"], 5.0);
        assert_eq!(item["devices"], json!(["本机"]));
    }
    add(1, 25.0, "wsl")?;
    let response = get(&client, &server, &path).await?;
    assert_eq!(response["items"][0]["devices"], json!(["本机", "wsl"]));
    assert_eq!(response["items"][0]["deltaPercent"], 15.0);
    let local = get(&client, &server, &format!("{path}&device=local")).await?;
    assert_eq!(local["items"][0]["deltaPercent"], 5.0);
    let quota = get(&client, &server, "/api/quota").await?;
    assert!(quota["historicalProviders"].is_array());
    assert!(quota.get("capacity").is_none());
    server.stop().await?;
    Ok(())
}

#[tokio::test]
async fn hidden_quota_samples_stay_hidden_for_peer_ids_and_mixed_selections() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (alice, bob, client, peer_id) = setup_alice_with_wsl_and_bob(root.path()).await?;
    for device in ["local", "bob"] {
        crate::quota::append_sample(
            alice.data_dir(),
            &crate::quota::estimator::QuotaSample {
                provider: "antigravity".to_owned(),
                account_key: "antigravity:cli".to_owned(),
                window: "session".to_owned(),
                sampled_at: chrono::Utc::now().to_rfc3339(),
                used_percent: 15.0,
                resets_at: None,
                source: "auto".to_owned(),
                device: Some(device.to_owned()),
                capture_source: Some("agy-cli".to_owned()),
                identity_kind: Some("device-fallback".to_owned()),
            },
        )?;
    }
    let query = |device: &str| format!("/api/quota/samples?provider=antigravity&device={device}");
    let before = get(&client, &alice, &query(&peer_id)).await?;
    assert_eq!(before["samples"][0]["device"], "bob");
    patch_device(
        &client,
        &alice,
        json!({"device":"peer:bob","visible":false}),
    )
    .await?;
    for selection in ["bob", "peer:bob", &peer_id] {
        let response = get(&client, &alice, &query(selection)).await?;
        assert_eq!(response["total"], 0);
    }
    let mixed = get(&client, &alice, &query(&format!("local,{peer_id}"))).await?;
    let local_samples: Vec<_> = mixed["samples"]
        .as_array()
        .context("mixed samples")?
        .iter()
        .filter(|sample| sample["accountKey"] == "antigravity:cli" && sample["device"] == "local")
        .collect();
    assert_eq!(local_samples.len(), 1);
    assert!(
        !mixed["samples"]
            .as_array()
            .context("mixed samples")?
            .iter()
            .any(|sample| sample["accountKey"] == "antigravity:cli" && sample["device"] == "bob")
    );
    alice.stop().await?;
    bob.stop().await?;
    Ok(())
}
