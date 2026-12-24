use super::collect::parse_kimi_usage_body;
use super::*;

#[test]
fn sampler_separates_accounts_and_preserves_expired_observations() -> Result<()> {
    let data = tempfile::tempdir()?;
    let now = Utc::now();
    let mut quota = unavailable_kimi("kimi:alpha".into(), "Kimi".into(), "api-key", "unused");
    quota.available = true;
    quota.reason = None;
    quota.fetched_at = Some(now.to_rfc3339());
    quota.windows.push(QuotaWindow {
        kind: "weekly".into(),
        label: "Weekly".into(),
        used_percent: 20.0,
        resets_at: None,
        amounts: None,
    });
    append_sample(
        data.path(),
        &QuotaSample {
            provider: "kimi".into(),
            account_key: quota.account_key.clone(),
            window: "weekly".into(),
            sampled_at: (now - chrono::Duration::days(91)).to_rfc3339(),
            used_percent: 10.0,
            resets_at: None,
            source: "auto".into(),
            device: None,
            capture_source: None,
            identity_kind: None,
        },
    )?;
    let mut other = quota.clone();
    other.account_key = "kimi:beta".into();
    record_auto_samples(data.path(), std::slice::from_ref(&quota))?;
    record_auto_samples(data.path(), &[quota, other])?;
    let samples = store::samples(data.path());
    let raw = serde_json::to_string(&samples)?;
    assert_eq!(load_samples(data.path()).len(), 2);
    assert!(raw.contains("captureSource"));
    assert!(raw.contains("api-key"));
    assert!(raw.contains("identityKind"));
    assert!(raw.contains("observed-account"));
    assert_eq!(
        samples
            .iter()
            .map(|s| s.account_key.as_str())
            .collect::<Vec<_>>(),
        ["kimi:alpha", "kimi:alpha", "kimi:beta"]
    );
    Ok(())
}

#[test]
fn disk_cached_named_kimi_and_sample_write_errors_surface_cleanly() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut quota = unavailable_kimi("kimi:work".into(), "Kimi · Work".into(), "api-key", "err");
    quota.available = true;
    quota.reason = None;
    quota.fetched_at = Some(Utc::now().to_rfc3339());
    quota.windows.push(QuotaWindow {
        kind: "session".into(),
        label: "5-hour".into(),
        used_percent: 33.0,
        resets_at: None,
        amounts: None,
    });
    write_cached_provider(data.path(), &quota);
    let loaded = read_cached_provider(data.path(), "kimi:work").expect("cached named kimi");
    assert_eq!(loaded.reason.as_deref(), Some("stale"));
    assert_eq!(loaded.windows[0].used_percent, 33.0);

    // An invalid standalone database must yield an Err, never a legacy-file fallback.
    let blocked = tempfile::tempdir()?;
    fs::write(blocked.path().join("quota.sqlite3"), b"not-a-database")?;
    let write_res = record_auto_samples(blocked.path(), &[quota]);
    assert!(write_res.is_err());

    // Window resolver handles today/24h/7d/day and rejects invalid ranges.
    let now = Local::now();
    let (f_today, t_today) = resolve_consumption_window(
        &ConsumptionQuery {
            range: Some("today".into()),
            ..ConsumptionQuery::default()
        },
        now,
    )
    .expect("today window");
    assert!(f_today <= t_today);
    assert!(
        resolve_consumption_window(
            &ConsumptionQuery {
                range: Some("bogus".into()),
                ..ConsumptionQuery::default()
            },
            now,
        )
        .is_none()
    );
    Ok(())
}

fn antigravity_card(account_key: &str, label: &str, device: &str) -> ProviderQuota {
    ProviderQuota {
        provider: "antigravity".into(),
        tool: "antigravity".into(),
        label: label.into(),
        available: true,
        reason: None,
        source: Some("hub-rpc".into()),
        plan_type: None,
        credits_balance: None,
        reset_credits: None,
        account_key: account_key.into(),
        fetched_at: Some("2026-12-14T02:00:00Z".into()),
        windows: vec![QuotaWindow {
            kind: "session".into(),
            label: "Gemini · 5 小时".into(),
            used_percent: 20.0,
            resets_at: Some("2026-12-14T06:00:00Z".into()),
            amounts: None,
        }],
        device: device.into(),
        device_label: device.into(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    }
}

fn quota_service(dir: &Path) -> Result<Arc<QuotaService>> {
    let (usage, _worker) = UsageState::initialize(crate::usage::Options {
        data_dir: dir.to_owned(),
        sources: dm_collect::SOURCES
            .iter()
            .map(|s| (s.tool, dm_collect::Locations::new(dir.join(s.tool.id()))))
            .collect(),
        legacy_db: None,
        pricing: None,
        include_wsl: false,
        wsl_distros: Vec::new(),
        skip_synced_distros: true,
        scan_interval_sec: 300,
        path_settings: None,
    })?;
    Ok(QuotaService::new(usage))
}

#[tokio::test]
async fn quota_get_and_refresh_share_store_projection() -> Result<()> {
    let data = tempfile::tempdir()?;
    let svc = quota_service(data.path())?;
    let mut fresh = antigravity_card("antigravity:1111222233334444", "Antigravity", "local");
    fresh.source = Some("cli-hub-rpc".to_owned());
    fresh.plan_type = Some("Google AI Ultra 5x".to_owned());
    fresh.fetched_at = Some(Utc::now().to_rfc3339());
    {
        let mut cache = svc.cache.lock().expect("provider cache");
        cache.providers = vec![fresh.clone()];
        cache.fetched_at = Some(Instant::now());
    }
    let refreshed = svc.sample_once(false).await;
    assert_eq!(refreshed.len(), 1);
    assert_eq!(load_samples(data.path()).len(), 1);
    {
        let mut cache = svc.cache.lock().expect("provider cache");
        cache.providers.clear();
        cache.fetched_at = None;
    }
    let projected = svc.read_cached_providers().await;
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0].account_key, refreshed[0].account_key);
    assert_eq!(projected[0].plan_type, refreshed[0].plan_type);
    assert_eq!(
        projected[0].windows[0].used_percent,
        refreshed[0].windows[0].used_percent
    );
    assert!(
        collect_historical_providers(store::providers(data.path()), &projected, None, None, None)
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn cached_providers_replace_default_placeholder_and_fill_live_plan() -> Result<()> {
    let data = tempfile::tempdir()?;
    let svc = quota_service(data.path())?;
    let key = "antigravity:1111222233334444";
    let mut disk = antigravity_card(key, "Antigravity", "local");
    disk.source = Some("cli-hub-rpc".into());
    disk.plan_type = Some("Google AI Pro · Trial".into());
    write_cached_provider(data.path(), &disk);
    let mut placeholder = antigravity_card("antigravity:default", "Antigravity", "local");
    placeholder.available = false;
    placeholder.windows.clear();
    svc.cache.lock().expect("cache").providers = vec![placeholder];
    let restored = svc.read_cached_providers().await;
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].account_key, key);
    assert!(restored[0].available);
    assert_eq!(restored[0].plan_type, disk.plan_type);

    let mut live = antigravity_card(key, "Antigravity", "local");
    live.windows[0].used_percent = 76.0;
    svc.cache.lock().expect("cache").providers = vec![live];
    let merged = svc.read_cached_providers().await;
    assert!(merged[0].reason.is_none());
    assert!((merged[0].windows[0].used_percent - 76.0).abs() < f64::EPSILON);
    let items = build_consumption_items(
        &merged,
        &[],
        &[],
        &index::ResolvedSampleIndex::new(vec![]),
        &[],
        0,
        i64::MAX,
        None,
        None,
    );
    assert_eq!(items[0].plan_type, disk.plan_type);
    Ok(())
}

#[test]
fn hub_missing_identity_never_persists_default_sample() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut card = antigravity_card("antigravity:default", "Antigravity", "local");
    card.fetched_at = Some(Utc::now().to_rfc3339());
    assert_eq!(record_auto_samples(data.path(), &[card])?, 0);
    assert!(load_samples(data.path()).is_empty());
    assert!(!estimator_dir(data.path()).join("samples.jsonl").exists());
    Ok(())
}

#[test]
fn sampler_skips_cached_stale_and_unchanged_observations() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut card = antigravity_card("antigravity:1111222233334444", "Antigravity", "local");
    card.source = Some("cli-hub-rpc".into());
    card.fetched_at = Some(Utc::now().to_rfc3339());
    for reason in ["cached_hub_not_running", "cached", "stale"] {
        card.reason = Some(reason.into());
        assert_eq!(
            record_auto_samples(data.path(), std::slice::from_ref(&card))?,
            0
        );
    }
    card.reason = None;
    assert_eq!(
        record_auto_samples(data.path(), std::slice::from_ref(&card))?,
        1
    );
    card.windows[0].used_percent = 80.0;
    assert_eq!(record_auto_samples(data.path(), &[card])?, 0);
    assert_eq!(load_samples(data.path()).len(), 1);
    Ok(())
}

#[tokio::test]
async fn codex_distinguishes_missing_auth_disabled_oauth_and_empty_rollout() -> Result<()> {
    let data = tempfile::tempdir()?;
    let dir = data.path();
    let svc = quota_service(dir)?;
    let roots = [dir.to_owned()];
    for (oauth, reason) in [
        (true, "not_signed_in"),
        (false, "oauth_disabled_no_rollout"),
    ] {
        let cards = svc.fetch_codex(dir, &roots, oauth).await;
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].reason.as_deref(), Some(reason));
    }
    fs::create_dir_all(dir.join("sessions"))?;
    fs::write(dir.join("sessions/rollout-test.jsonl"), "{}")?;
    for oauth in [true, false] {
        let cards = svc.fetch_codex(dir, &roots, oauth).await;
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].reason.as_deref(), Some("rollout_empty"));
    }
    Ok(())
}

#[tokio::test]
async fn codex_quota_never_borrows_another_roots_identity_or_cached_balance() -> Result<()> {
    let data = tempfile::tempdir()?;
    let dir = data.path();
    let svc = quota_service(dir)?;
    let roots = [dir.join("first"), dir.join("second")];
    for root in &roots {
        fs::create_dir_all(root)?;
    }
    fs::write(
        roots[0].join("auth.json"),
        r#"{"tokens":{"access_token":"mock-token"}}"#,
    )?;
    fs::write(
        roots[1].join("auth.json"),
        r#"{"tokens":{"access_token":"other","account_id":"other"}}"#,
    )?;
    let cards = svc.fetch_codex(dir, &roots, false).await;
    assert_eq!(cards.len(), 1);
    let quota = &cards[0];
    assert_eq!(quota.account_key, "openai:default");

    let cached =
        parse_codex_wham_at(&usage_body(2), "openai:1111222233334444", Utc::now()).unwrap();
    write_cached_provider(dir, &cached);
    let fallback = read_cached_provider(dir, &quota.account_key).unwrap();
    assert!(fallback.reset_credits.is_none());
    assert!(fallback.credits_balance.is_none());
    Ok(())
}

fn usage_body(count: u32) -> Value {
    json!({
        "rate_limit": {"primary_window": {"used_percent": 12}},
        "credits": {"balance": "12.50"},
        "rate_limit_reset_credits": {"available_count": count}
    })
}

#[test]
fn codex_wham_distinguishes_missing_invalid_zero_and_positive_counts() {
    let now = Utc::now();
    let parse = |body: &Value| parse_codex_wham_at(body, "openai:test", now).unwrap();
    let mut body = usage_body(3);
    let quota = parse(&body);
    assert_eq!(quota.credits_balance, Some(12.5));
    let credits = quota.reset_credits.unwrap();
    assert_eq!(credits.available_count, 3);
    assert_eq!(credits.observed_at, now.to_rfc3339());
    assert_eq!(credits.detail_state, ResetCreditDetailState::NotRequested);
    body["credits"]["balance"] = json!(12.5);
    body["rate_limit_reset_credits"] = json!({});
    assert_eq!(parse(&body).credits_balance, Some(12.5));
    assert!(parse(&body).reset_credits.is_none());
    for invalid in [json!(-1), json!(1.5), json!(4_294_967_296_u64), json!(null)] {
        body["rate_limit_reset_credits"]["available_count"] = invalid;
        assert!(parse(&body).reset_credits.is_none());
    }
    body["rate_limit_reset_credits"]["available_count"] = json!(0.0);
    assert_eq!(parse(&body).reset_credits.unwrap().available_count, 0);
}

async fn mock_wham(
    svc: &QuotaService,
    account_key: &str,
    count: u32,
    status: StatusCode,
    detail: Value,
    expected_probes: usize,
) -> Result<ResetCredits> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let probes = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&probes);
    let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let detail = detail.clone();
        let counter = Arc::clone(&counter);
        async move {
            assert_eq!(req.method(), "GET");
            assert_eq!(req.headers()["authorization"], "Bearer mock-token");
            assert_eq!(req.headers()["chatgpt-account-id"], "mock-account");
            match req.uri().path() {
                "/wham/usage" => (StatusCode::OK, Json(usage_body(count))),
                "/wham/rate-limit-reset-credits" => {
                    counter.fetch_add(1, Ordering::SeqCst);
                    if status == StatusCode::REQUEST_TIMEOUT {
                        std::future::pending::<()>().await;
                    }
                    (status, Json(detail))
                }
                _ => panic!("unexpected WHAM request"),
            }
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}/wham", listener.local_addr()?);
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let auth = CodexAuth {
        access_token: "mock-token".into(),
        account_id: Some("mock-account".into()),
    };
    let dir = svc.usage.snapshot().data_dir;
    let timeout = if status == StatusCode::REQUEST_TIMEOUT {
        Duration::from_millis(150)
    } else {
        Duration::from_secs(3)
    };
    let quota = svc
        .fetch_codex_wham_at(
            &dir,
            account_key,
            &auth,
            &format!("{base}/usage"),
            &format!("{base}/rate-limit-reset-credits"),
            timeout,
        )
        .await
        .map_err(anyhow::Error::msg)?;
    server.abort();
    assert_eq!(probes.load(Ordering::SeqCst), expected_probes);
    let disk = store::for_dir(&dir)
        .query_account("openai", account_key)?
        .and_then(|account| account.snapshot_json)
        .expect("stored Codex snapshot");
    for secret in ["mock-id", "mock-account", "mock-token", "@example.com"] {
        assert!(!disk.contains(secret));
    }
    let cached = read_cached_provider(&dir, account_key).unwrap();
    assert_eq!(quota.reset_credits, cached.reset_credits);
    let credits = quota.reset_credits.unwrap();
    assert_eq!(credits.available_count, count);
    Ok(credits)
}

fn mock_quota_service(dir: &Path) -> Result<Arc<QuotaService>> {
    let mut svc = quota_service(dir)?;
    Arc::get_mut(&mut svc).unwrap().http = reqwest::Client::builder().no_proxy().build()?;
    Ok(svc)
}

#[tokio::test]
async fn codex_reset_credits_group_expiries_and_cache_by_account_and_count() -> Result<()> {
    let data = tempfile::tempdir()?;
    let svc = mock_quota_service(data.path())?;
    let now = Utc::now();
    let soon = (now + Days::new(2)).to_rfc3339();
    let later = (now + Days::new(9)).to_rfc3339();
    let detail = json!({"credits": [
        {"id":"mock-id-1", "status":"available", "expires_at":null},
        {"id":"mock-id-2", "status":"available", "expires_at":later},
        {"id":"mock-id-3", "status":"available", "expires_at":soon, "email":"x@example.com"},
        {"id":"mock-id-4", "status":"available", "expires_at":soon},
        {"id":"mock-id-5", "status":"used","expires_at":"bad"},
        {"id":" ", "status":"available"}
    ]});
    let key = "openai:1111222233334444";
    let credits = mock_wham(&svc, key, 4, StatusCode::OK, detail.clone(), 1).await?;
    assert_eq!(credits.detail_state, ResetCreditDetailState::Available);
    assert_eq!(credits.next_expiry_at, Some(soon.clone()));
    assert_eq!(credits.expiring_within_7d, Some(2));
    assert_eq!(
        serde_json::to_value(&credits)?["expires"],
        json!([
            {"count":2, "expiresAt":soon}, {"count":1, "expiresAt":later}, {"count":1, "expiresAt":null}
        ])
    );
    let cached = mock_wham(&svc, key, 4, StatusCode::OK, Value::Null, 0).await?;
    assert_eq!(cached.expires, credits.expires);
    {
        let mut cache = svc.reset_credits_cache.lock().unwrap();
        let earlier = Instant::now()
            .checked_sub(Duration::from_secs(60))
            .unwrap_or_else(Instant::now);
        for i in 0..31 {
            cache.insert(format!("openai:seed-{i}"), (earlier, credits.clone()));
        }
    }
    mock_wham(
        &svc,
        "openai:5555666677778888",
        4,
        StatusCode::OK,
        detail.clone(),
        1,
    )
    .await?;
    {
        let mut cache = svc.reset_credits_cache.lock().unwrap();
        assert_eq!(cache.len(), 32);
        let ts = &mut cache.get_mut(key).unwrap().0;
        *ts = ts.checked_sub(RESET_CREDITS_TTL).unwrap_or(*ts);
    }
    mock_wham(&svc, key, 4, StatusCode::OK, detail.clone(), 1).await?;
    let zero = mock_wham(&svc, key, 0, StatusCode::OK, Value::Null, 0).await?;
    assert_eq!(zero.detail_state, ResetCreditDetailState::Available);
    assert_eq!(zero.expiring_within_7d, Some(0));
    assert_eq!(zero.expires, Some(vec![]));
    mock_wham(&svc, key, 4, StatusCode::OK, detail.clone(), 1).await?;
    let mismatch = mock_wham(&svc, key, 3, StatusCode::OK, detail, 1).await?;
    assert_eq!(mismatch.detail_state, ResetCreditDetailState::Partial);
    assert_eq!(mismatch.next_expiry_at, None);
    assert_eq!(mismatch.expiring_within_7d, None);
    assert_eq!(mismatch.expires, None);
    Ok(())
}

#[tokio::test]
async fn codex_reset_credit_detail_failures_keep_usage_count_and_retry() -> Result<()> {
    use ResetCreditDetailState::{SignInExpired, Unavailable};
    let data = tempfile::tempdir()?;
    let svc = mock_quota_service(data.path())?;
    let malformed = json!({"credits":[{"id":"mock-id","status":"available","expires_at":"bad"}]});
    for (status, state) in [
        (StatusCode::UNAUTHORIZED, SignInExpired),
        (StatusCode::FORBIDDEN, SignInExpired),
        (StatusCode::TOO_MANY_REQUESTS, Unavailable),
        (StatusCode::OK, Unavailable),
        (StatusCode::REQUEST_TIMEOUT, Unavailable),
    ] {
        let credits = mock_wham(
            &svc,
            "openai:1111222233334444",
            1,
            status,
            malformed.clone(),
            1,
        )
        .await?;
        assert_eq!(credits.detail_state, state);
        assert_eq!(credits.expires, None);
    }
    Ok(())
}

#[tokio::test]
async fn quota_requests_preserve_http_status_and_timeout() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}", listener.local_addr()?);
    for status in [401, 403, 429] {
        let serve = async {
            let (stream, _) = listener.accept().await?;
            let mut reader = tokio::io::BufReader::new(stream);
            let mut line = String::new();
            while reader.read_line(&mut line).await? > 0 && !line.trim().is_empty() {
                line.clear();
            }
            let response = format!(
                "HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            reader.get_mut().write_all(response.as_bytes()).await
        };
        let (served, result) = tokio::join!(serve, fetch_quota_json(client.get(&url)));
        served?;
        assert_eq!(result.unwrap_err(), format!("http_{status}"));
    }
    let timeout = fetch_quota_json(client.get(&url).timeout(Duration::from_millis(50))).await;
    assert_eq!(timeout.unwrap_err(), "timeout");
    Ok(())
}

fn legacy_antigravity_sample(account_key: &str) -> QuotaSample {
    QuotaSample {
        sampled_at: "2026-12-14T00:30:00Z".into(),
        provider: "antigravity".into(),
        account_key: account_key.into(),
        window: "session".into(),
        used_percent: 5.0,
        resets_at: Some("2026-12-14T06:00:00Z".into()),
        source: "auto".into(),
        device: None,
        capture_source: None,
        identity_kind: None,
    }
}

#[test]
fn dedupe_samples_normalizes_instants_and_preserves_device_provenance() {
    let sample = legacy_antigravity_sample("antigravity:ultra");
    let mut samples = vec![
        QuotaSample {
            sampled_at: "2026-12-14T00:30:00+00:00".into(),
            ..sample.clone()
        },
        QuotaSample {
            sampled_at: "2026-12-14T00:30:00.000Z".into(),
            device: Some("local".into()),
            ..sample.clone()
        },
        QuotaSample {
            sampled_at: "2026-12-14T00:30:00+00:00".into(),
            device: Some("wsl".into()),
            used_percent: 15.0,
            ..sample
        },
    ];
    dedupe_samples(&mut samples);
    assert_eq!(samples.len(), 2);
    assert_eq!(sample_device_label(&samples[0]), "本机");
    assert_eq!(sample_device_label(&samples[1]), "wsl");
    assert!((samples[1].used_percent - 15.0).abs() < f64::EPSILON);
}

#[test]
fn extracts_codex_and_kimi_membership_tiers_and_unified_kimi_uid() {
    assert_eq!(normalize_codex_plan("plus").as_deref(), Some("Plus"));
    assert_eq!(normalize_codex_plan("prolite").as_deref(), Some("Pro 5x"));
    assert_eq!(normalize_codex_plan("pro").as_deref(), Some("Pro 20x"));
    assert_eq!(normalize_codex_plan("pro_20x").as_deref(), Some("Pro 20x"));
    assert_eq!(
        normalize_codex_plan("enterprise").as_deref(),
        Some("Enterprise")
    );

    let payload =
        URL_SAFE_NO_PAD.encode(r#"{"https://api.openai.com/auth":{"chatgpt_plan_type":"plus"}}"#);
    let fake_jwt = format!("hdr.{payload}.sig");
    assert_eq!(
        extract_codex_plan_from_id_token(&fake_jwt).as_deref(),
        Some("Plus")
    );

    assert_eq!(
        kimi_me_url("https://api.kimi.com/coding/v1/usages"),
        "https://api.kimi.com/coding/v1/me"
    );
    let me = parse_kimi_me_body(&json!({
        "user_id": "cq8ge8mcp7f486k60lpg",
        "user_level": 25,
        "user_level_name": "Allegretto"
    }));
    assert_eq!(me.user_id.as_deref(), Some("cq8ge8mcp7f486k60lpg"));
    assert_eq!(me.user_level_name.as_deref(), Some("Allegretto"));
}

#[test]
fn parses_kimi_modern_usages_and_skips_uncapped_legacy_weekly_window() {
    let dual = json!({
        "usage": {
            "limit": "100",
            "remaining": "100",
            "resetTime": "2026-12-27T03:34:42.542350Z"
        },
        "limits": [
            {
                "window": { "duration": 300, "timeUnit": "TIME_UNIT_MINUTE" },
                "detail": {
                    "limit": "100",
                    "remaining": "100",
                    "resetTime": "2026-12-23T15:34:42.542350Z"
                }
            }
        ],
        "usages": {
            "limit_5h": { "used_ratio": 0.125, "reset_time": "2026-12-23T15:34:41Z" },
            "limit_month_total": { "used_ratio": 0.7098, "reset_time": "2027-01-01T00:00:00Z" },
            "limit_month_code": { "used_ratio": 0.69, "reset_time": "2027-01-01T00:00:00Z" }
        }
    });
    let windows = parse_kimi_usage_body(&dual);
    assert_eq!(windows.len(), 3);
    assert!(windows.iter().all(|w| w.kind != "weekly"));

    let by_kind: BTreeMap<&str, &QuotaWindow> =
        windows.iter().map(|w| (w.kind.as_str(), w)).collect();
    let s5h = by_kind["session"];
    assert_eq!(s5h.label, "5-hour");
    assert!((s5h.used_percent - 12.5).abs() < 1e-6);
    assert_eq!(s5h.resets_at.as_deref(), Some("2026-12-23T15:34:41+00:00"));

    let monthly = by_kind["monthly"];
    assert_eq!(monthly.label, "Monthly");
    assert!((monthly.used_percent - 70.98).abs() < 1e-6);
    assert_eq!(
        monthly.resets_at.as_deref(),
        Some("2027-01-01T00:00:00+00:00")
    );

    let code = by_kind["bucket:month-code"];
    assert_eq!(code.label, "Monthly code");
    assert!((code.used_percent - 69.0).abs() < 1e-6);

    // Modern `usages`-only payload (when legacy `usage` and `limits` are eventually removed).
    let modern_only = json!({
        "usages": {
            "limit_5h": { "used_ratio": 0, "reset_time": "2026-12-23T15:34:41Z" },
            "limit_month_total": { "used_ratio": 0.42, "reset_time": "2027-01-01T00:00:00Z" }
        }
    });
    let modern_windows = parse_kimi_usage_body(&modern_only);
    assert_eq!(modern_windows.len(), 2);
    assert_eq!(modern_windows[0].kind, "monthly");
    assert!((modern_windows[0].used_percent - 42.0).abs() < 1e-6);
    assert_eq!(modern_windows[1].kind, "session");
    assert!((modern_windows[1].used_percent - 0.0).abs() < 1e-6);

    // Legacy `usage` (7d) and 7-day/weekly `limits[]` entries are ignored even without `usages`;
    // MONTH and 5h entries in `limits[]` remain supported.
    let legacy = json!({
        "usage": { "limit": "100", "remaining": "80", "resetTime": "2026-12-27T03:34:42Z" },
        "limits": [
            {
                "window": { "duration": 7, "timeUnit": "TIME_UNIT_DAY" },
                "detail": { "used": "20", "limit": "100", "resetTime": "2026-12-27T03:34:42Z" }
            },
            {
                "window": { "duration": 1, "timeUnit": "TIME_UNIT_WEEK" },
                "detail": { "used": "15", "limit": "100", "resetTime": "2026-12-27T03:34:42Z" }
            },
            {
                "window": { "duration": 1, "timeUnit": "TIME_UNIT_MONTH" },
                "detail": { "used": "30", "limit": "100", "resetTime": "2027-01-01T00:00:00Z" }
            }
        ]
    });
    let legacy_windows = parse_kimi_usage_body(&legacy);
    assert_eq!(legacy_windows.len(), 1);
    assert_eq!(legacy_windows[0].kind, "monthly");
    assert!((legacy_windows[0].used_percent - 30.0).abs() < 1e-6);
}

#[test]
fn historical_provider_archive_retains_switched_accounts_and_removes_safely() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let dir = tmp.path();

    let mut pro = antigravity_card("antigravity:1111222233334444", "Antigravity", "local");
    pro.plan_type = Some("Google AI Pro".into());
    pro.fetched_at = Some("2026-12-15T08:00:00Z".into());

    let mut ultra = antigravity_card("antigravity:aaaa222233334444", "Antigravity", "local");
    ultra.plan_type = Some("Google AI Ultra 5x".into());
    ultra.fetched_at = Some("2026-12-16T08:00:00Z".into());

    // Legacy displaced cache file (existing disk format) + unified archive.
    write_cached_provider(dir, &pro);
    write_cached_provider(dir, &ultra);
    archive_verified_provider(dir, &pro);
    archive_verified_provider(dir, &ultra);

    // Unverified default accounts must never be archived.
    let default_card = antigravity_card("antigravity:default", "Antigravity", "local");
    archive_verified_provider(dir, &default_card);
    assert!(verified_archive_slot("antigravity", "antigravity:default").is_none());
    assert!(verified_archive_slot("antigravity", "antigravity:../escape").is_none());

    // When Ultra is active, Pro appears in historicalProviders with account_state="switched".
    let historical = collect_historical_providers(
        store::providers(dir),
        std::slice::from_ref(&ultra),
        None,
        None,
        None,
    );
    assert_eq!(historical.len(), 1);
    assert_eq!(historical[0].account_key, "antigravity:1111222233334444");
    assert_eq!(historical[0].plan_type.as_deref(), Some("Google AI Pro"));
    assert_eq!(historical[0].account_state.as_deref(), Some("switched"));
    assert_eq!(historical[0].reason.as_deref(), Some("historical_switched"));

    // Historical snapshots must never write auto samples.
    let written = record_auto_samples(dir, &historical).expect("auto samples");
    assert_eq!(written, 0);

    // Switching back to Pro moves Pro out of historicalProviders and puts Ultra into it.
    let switched_back =
        collect_historical_providers(store::providers(dir), &[pro], None, None, None);
    assert_eq!(switched_back.len(), 1);
    assert_eq!(switched_back[0].account_key, "antigravity:aaaa222233334444");

    // Removing Pro deletes both unified archive and legacy hash cache without touching Ultra.
    let removed = remove_archived_provider(dir, "antigravity", "antigravity:1111222233334444");
    assert_eq!(removed, 1);
    let after_remove =
        collect_historical_providers(store::providers(dir), &[ultra], None, None, None);
    assert!(after_remove.is_empty());
}

#[test]
fn hiding_a_tool_changes_the_read_endpoints_only() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut quota = unavailable_kimi("kimi:alpha".into(), "Kimi".into(), "api-key", "unused");
    quota.available = true;
    quota.reason = None;
    quota.fetched_at = Some(Utc::now().to_rfc3339());
    quota.windows.push(QuotaWindow {
        kind: "weekly".into(),
        label: "Weekly".into(),
        used_percent: 20.0,
        resets_at: None,
        amounts: None,
    });
    AppSettings::update_in_dir(data.path(), |app| {
        app.hidden_quota_tools = vec!["kimi".into()];
        Ok(())
    })?;

    // Sampling and storage do not consult the display switch.
    record_auto_samples(data.path(), std::slice::from_ref(&quota))?;
    assert_eq!(load_samples(data.path()).len(), 1);
    // Neither does the export that peers read.
    assert_eq!(providers_for_sync(data.path()).len(), 1);

    let mut providers = vec![quota];
    let mut historical = Vec::new();
    let app = AppSettings::load_from_dir(data.path())?;
    let states = super::visibility::apply_tool_visibility(
        &mut providers,
        &mut historical,
        &QuotaVisibility::from_settings(&app),
    );
    assert!(providers.is_empty());
    let kimi = &states[1];
    assert!(kimi.hidden);
    assert_eq!(kimi.accounts, 1);
    Ok(())
}

#[test]
fn lane_is_derived_from_source_and_stale_maps_to_cached_plus_last_error() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut wham = unavailable_kimi(
        "openai:1111222233334444".into(),
        "Codex".into(),
        "wham",
        "unused",
    );
    wham.provider = "openai".into();
    wham.tool = "codex".into();
    wham.available = true;
    wham.reason = None;
    wham.fetched_at = Some(Utc::now().to_rfc3339());
    wham.windows.push(QuotaWindow {
        kind: "session".into(),
        label: "5-hour".into(),
        used_percent: 15.0,
        resets_at: None,
        amounts: None,
    });
    assert_eq!(store::lane_for_provider(&wham).lane_id, "codex-wham");
    store::apply_provider(data.path(), &wham, &[])?;

    // A reading from omp-history must use its own lane even when the account already exists.
    let mut omp = wham.clone();
    omp.source = Some("omp-history".into());
    assert_eq!(store::lane_for_provider(&omp).lane_id, "omp-history");

    // A failed refresh turns probe health stale and surfaces cached_timeout + orthogonal last_error.
    let mut failed = wham.clone();
    failed.available = false;
    failed.reason = Some("timeout".into());
    failed.windows.clear();
    store::apply_provider(data.path(), &failed, &[])?;

    let restored = store::providers(data.path());
    let [card] = restored.as_slice() else {
        panic!("expected one stored account");
    };
    assert_eq!(card.reason.as_deref(), Some("cached_timeout"));
    assert_eq!(card.last_error.as_deref(), Some("timeout"));
    assert_eq!(card.freshness.as_deref(), Some("cached"));
    Ok(())
}
