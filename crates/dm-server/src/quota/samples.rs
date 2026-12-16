use super::{
    ALGORITHM_VERSION, AccountIdentity, AppSettings, AppState, Arc, CalibrationSession,
    Deserialize, Digest, IntoResponse, Json, Path, PathBuf, ProviderQuota, Query,
    QuotaEstimationSourceConfig, QuotaSample, QuotaService, RETENTION_MS, Response, Result,
    SamplesQuery, Sha256, State, StatusCode, UsageEntry, Utc, Value, antigravity, estimator,
    estimator_dir, identity, index, ingest_account, is_named_kimi, json,
    matches_selected_local_device, quota_matches, quota_path_matches, sample_time, store,
};

pub(super) fn load_samples(data_dir: &Path) -> Vec<QuotaSample> {
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    store::samples(data_dir)
        .into_iter()
        .filter(|sample| {
            sample_time(&sample.sampled_at) >= cutoff
                && (sample.provider != "antigravity"
                    || antigravity::trusted_cache(sample.capture_source.as_deref()))
        })
        .collect()
}

pub(crate) fn append_sample(data_dir: &Path, sample: &QuotaSample) -> Result<()> {
    store::append_sample(data_dir, sample).map(|_| ())
}

pub(super) fn named_kimi_cache_path(data_dir: &Path, account_key: &str) -> PathBuf {
    let hash = hex::encode(Sha256::digest(account_key.as_bytes()));
    estimator_dir(data_dir).join(format!("kimi-account-{hash:.16}.json"))
}

pub(super) fn load_disk_cached_providers(data_dir: &Path) -> Vec<ProviderQuota> {
    store::providers(data_dir)
        .into_iter()
        .map(|mut quota| {
            if quota.reason.is_none() {
                quota.reason = Some("stale".to_owned());
            }
            quota
        })
        .collect()
}

pub(crate) fn providers_for_sync(data_dir: &Path) -> Vec<ProviderQuota> {
    load_disk_cached_providers(data_dir)
}

pub(crate) fn samples_for_sync(data_dir: &Path) -> Vec<QuotaSample> {
    load_samples(data_dir)
}

pub(super) fn sanitize_sample_error(err: &anyhow::Error) -> String {
    let msg = err.to_string();
    let short: String = msg.chars().take(160).collect();
    format!("quota_sample_write_failed: {short}")
}

pub(super) fn sample_identity(identity: &AccountIdentity, source: Option<&str>) -> &'static str {
    if matches!(identity, AccountIdentity::DeviceLocal { .. }) {
        "device-fallback"
    } else if identity::source_requires_verified(source) {
        "verified-account"
    } else if source.is_some() {
        "observed-account"
    } else {
        "legacy-unknown"
    }
}

pub(super) fn record_auto_samples(data_dir: &Path, providers: &[ProviderQuota]) -> Result<usize> {
    let mut existing = load_samples(data_dir);
    let history = load_history(data_dir);
    let mut written = 0_usize;

    for p in providers {
        if p.account_state
            .as_deref()
            .is_some_and(|state| state != "current")
        {
            continue;
        }
        let Ok(account) = ingest_account("local", &p.provider, &p.account_key, p.source.as_deref())
        else {
            continue;
        };
        if !p.available || p.reason.is_some() {
            store::apply_provider(data_dir, p, &[])?;
            continue;
        }
        let Some(observed_at) = p.fetched_at.as_ref() else {
            store::apply_provider(data_dir, p, &[])?;
            continue;
        };
        let observed_ms = sample_time(observed_at);
        if observed_ms < Utc::now().timestamp_millis() - RETENTION_MS {
            continue;
        }
        let bucket = index::SampleBucket::from_account(account.clone());
        let existing_index = index::ResolvedSampleIndex::new(existing.clone());
        let mut pending = Vec::new();
        let mut anchors = Vec::new();
        for w in &p.windows {
            let last = existing_index
                .samples_for(&bucket)
                .filter(|sample| sample.window == w.kind)
                .last();
            let should_write = match last {
                None => true,
                Some(prev) => {
                    let prev_ms = sample_time(&prev.sampled_at);
                    observed_ms > prev_ms
                        && ((prev.used_percent - w.used_percent).abs() >= 0.05
                            || prev.resets_at != w.resets_at
                            || observed_ms - prev_ms >= 10 * 60_000)
                }
            };
            if should_write {
                let sample = QuotaSample {
                    provider: p.provider.clone(),
                    window: w.kind.clone(),
                    sampled_at: observed_at.clone(),
                    used_percent: w.used_percent,
                    resets_at: w.resets_at.clone(),
                    account_key: account.identity.to_wire(),
                    source: "auto".to_owned(),
                    capture_source: Some(p.source.as_deref().unwrap_or("unknown").to_owned()),
                    identity_kind: Some(
                        sample_identity(&account.identity, p.source.as_deref()).to_owned(),
                    ),
                    device: Some(account.device.clone()),
                };
                written += 1;
                if matches!(w.kind.as_str(), "session" | "weekly")
                    && !matches!(&account.identity, AccountIdentity::Named { .. })
                {
                    anchors.push(sample.clone());
                }
                pending.push(sample);
            }
        }
        store::apply_provider(data_dir, p, &pending)?;
        for sample in anchors {
            record_auto_anchor(data_dir, &history, &existing, &sample)?;
        }
        existing.extend(pending);
    }
    Ok(written)
}

fn record_auto_anchor(
    data_dir: &Path,
    history: &[Value],
    samples: &[QuotaSample],
    end: &QuotaSample,
) -> Result<()> {
    let end_ms = sample_time(&end.sampled_at);
    let Ok(account) = ingest_account(
        end.device.as_deref().unwrap_or("local"),
        &end.provider,
        &end.account_key,
        end.capture_source.as_deref(),
    ) else {
        return Ok(());
    };
    let bucket = index::SampleBucket::from_account(account);
    let sample_index = index::ResolvedSampleIndex::new(samples.to_vec());
    let last_ended_at = history
        .iter()
        .find(|item| {
            item["accountKey"].as_str().is_some_and(|key| {
                ingest_account("local", &end.provider, key, None)
                    .map(index::SampleBucket::from_account)
                    .ok()
                    .as_ref()
                    == Some(&bucket)
            }) && item["window"] == end.window
        })
        .and_then(|item| item["endedAt"].as_str())
        .map(str::to_owned);
    let last_checkpoint = last_ended_at.as_deref().map_or(0, sample_time);
    let mut anchor = end;
    let earlier_samples: Vec<_> = sample_index
        .samples_for(&bucket)
        .filter(|sample| sample.window == end.window)
        .collect();
    for earlier in earlier_samples.into_iter().rev() {
        let earlier_ms = sample_time(&earlier.sampled_at);
        if earlier_ms < last_checkpoint
            || earlier.resets_at != end.resets_at
            || earlier.used_percent > anchor.used_percent
        {
            break;
        }
        anchor = earlier;
    }
    let dp = end.used_percent - anchor.used_percent;
    let span = end_ms - sample_time(&anchor.sampled_at);
    if dp >= 10.0 || (dp >= 4.0 && span >= 3_600_000) {
        append_history(
            data_dir,
            &json!({
                "id": format!("{}-{}-{end_ms}", end.account_key, end.window),
                "provider": end.provider,
                "accountKey": end.account_key,
                "window": end.window,
                "source": "auto",
                "scope": "local",
                "algorithmVersion": ALGORITHM_VERSION,
                "previousEndAt": last_ended_at,
                "startedAt": anchor.sampled_at,
                "endedAt": end.sampled_at,
                "startUsedPercent": anchor.used_percent,
                "endUsedPercent": end.used_percent,
                "deltaPercent": dp,
            }),
        )?;
    }
    Ok(())
}

pub(super) fn load_calibrations(data_dir: &Path) -> Vec<CalibrationSession> {
    store::get_setting(data_dir, "calibrations")
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_calibrations(data_dir: &Path, items: &[CalibrationSession]) -> Result<()> {
    store::set_setting(
        data_dir,
        "calibrations",
        &serde_json::to_string_pretty(items)?,
    )
}

fn load_history(data_dir: &Path) -> Vec<Value> {
    let mut items: Vec<Value> = store::get_setting(data_dir, "history")
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    items.reverse();
    items
}

fn append_history(data_dir: &Path, entry: &Value) -> Result<()> {
    let mut items: Vec<Value> = store::get_setting(data_dir, "history")
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    items.push(entry.clone());
    store::set_setting(data_dir, "history", &serde_json::to_string(&items)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationAction {
    pub action: String,
    #[serde(alias = "tool")]
    pub provider: String,
    pub account_key: Option<String>,
    #[serde(default = "default_window")]
    pub window: String,
}

fn default_window() -> String {
    "session".to_owned()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimationSourcesPatch {
    pub account_key: String,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub tools: Vec<String>,
}

pub async fn quota_history_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplesQuery>,
) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let items: Vec<_> = load_history(&data_dir)
            .into_iter()
            .filter(|item| {
                quota_matches(
                    &params,
                    item["provider"].as_str().unwrap_or_default(),
                    item["accountKey"].as_str().unwrap_or_default(),
                    item["window"].as_str().unwrap_or_default(),
                )
            })
            .collect();
        let total = items.len();
        let items: Vec<_> = items
            .into_iter()
            .skip(params.offset.unwrap_or(0))
            .take(params.limit.unwrap_or(30).clamp(1, 100))
            .collect();
        json!({ "items": items, "total": total })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "history_unavailable" })),
        )
            .into_response(),
    }
}

/// Persist custom per-account devices & tools used for quota capacity estimation.
pub async fn quota_estimation_sources_put(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<EstimationSourcesPatch>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let key = payload.account_key.trim().to_owned();
    if key.is_empty() || key.len() > 160 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_account_key" })),
        )
            .into_response();
    }
    let mut devices: Vec<String> = payload
        .devices
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s != "all")
        .collect();
    devices.sort();
    devices.dedup();

    let mut tools: Vec<String> = payload
        .tools
        .into_iter()
        .filter_map(|s| dm_core::Tool::from_id(s.trim()).map(|t| t.id().to_owned()))
        .collect();
    tools.sort();
    tools.dedup();

    let data_dir = state.usage.snapshot().data_dir;
    let updated = AppSettings::update_in_dir(&data_dir, |app| {
        if devices.is_empty() && tools.is_empty() {
            app.quota_estimation_sources.remove(&key);
        } else {
            app.quota_estimation_sources.insert(
                key.clone(),
                QuotaEstimationSourceConfig {
                    devices: devices.clone(),
                    tools: tools.clone(),
                },
            );
        }
        Ok(())
    });
    match updated {
        Ok(app) => Json(json!({
            "ok": true,
            "estimationSources": app.quota_estimation_sources,
        }))
        .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "settings_save_failed" })),
        )
            .into_response(),
    }
}

pub async fn quota_calibration_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CalibrationAction>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let providers = match payload.action.as_str() {
        "start" | "end" => state.quota.current_providers(true).await,
        "cancel" => Vec::new(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_action" })),
            )
                .into_response();
        }
    };
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;

    match tokio::task::spawn_blocking(move || {
        let _guard = svc.storage.lock().map_err(|_| "io_error")?;
        let active = update_calibration(&svc, &data_dir, &providers, &payload)?;
        Ok::<_, &'static str>(json!({
            "ok": true,
            "activeCalibrations": active,
            "capacity": svc.compute_capacities(&providers, "all"),
            "history": load_history(&data_dir).into_iter().take(30).collect::<Vec<_>>(),
        }))
    })
    .await
    {
        Ok(Ok(body)) => Json(body).into_response(),
        Ok(Err(code)) => (
            if code == "io_error" {
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::BAD_REQUEST
            },
            Json(json!({ "error": code })),
        )
            .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "calibration_failed" })),
        )
            .into_response(),
    }
}

fn update_calibration(
    svc: &QuotaService,
    data_dir: &Path,
    providers: &[ProviderQuota],
    action: &CalibrationAction,
) -> Result<Vec<CalibrationSession>, &'static str> {
    let mut active = load_calibrations(data_dir);
    let matches_account = |key: &str| {
        action
            .account_key
            .as_deref()
            .is_none_or(|expected| expected == key)
    };
    let pos = active.iter().position(|c| {
        quota_path_matches(&c.provider, &action.provider)
            && c.window == action.window
            && matches_account(&c.account_key)
    });
    if action.action == "cancel" {
        if let Some(index) = pos {
            active.remove(index);
            save_calibrations(data_dir, &active).map_err(|_| "io_error")?;
        }
        return Ok(active);
    }

    let provider = providers
        .iter()
        .find(|p| {
            p.available
                && p.reason.is_none()
                && quota_path_matches(&p.provider, &action.provider)
                && matches_account(&p.account_key)
        })
        .ok_or("quota_unavailable")?;
    if is_named_kimi(provider)
        || !matches!(
            provider.provider.as_str(),
            "openai" | "kimi" | "antigravity"
        )
    {
        return Err("usage_account_unavailable");
    }
    let window = provider
        .windows
        .iter()
        .find(|w| w.kind == action.window)
        .ok_or("window_not_found")?;
    let account = ingest_account(
        "local",
        &provider.provider,
        &provider.account_key,
        provider.source.as_deref(),
    )
    .map_err(|_| "quota_unavailable")?;
    let sample = QuotaSample {
        provider: provider.provider.clone(),
        window: window.kind.clone(),
        sampled_at: provider.fetched_at.clone().ok_or("quota_unavailable")?,
        used_percent: window.used_percent,
        resets_at: window.resets_at.clone(),
        account_key: account.identity.to_wire(),
        source: "manual-calibration".to_owned(),
        capture_source: Some(provider.source.as_deref().unwrap_or("unknown").to_owned()),
        identity_kind: Some(
            sample_identity(&account.identity, provider.source.as_deref()).to_owned(),
        ),
        device: Some(account.device),
    };
    let end = sample_time(&sample.sampled_at);
    if end == 0 || Utc::now().timestamp_millis() - end > 5 * 60_000 {
        return Err("stale_quota");
    }
    if action.action == "start" {
        if pos.is_some() {
            return Err("calibration_already_active");
        }
        // Settle any valid prior auto observation segment before resetting start point.
        let existing = load_samples(data_dir);
        let history = load_history(data_dir);
        let _ = record_auto_anchor(data_dir, &history, &existing, &sample);
        active.push(CalibrationSession {
            id: format!("{}-{}-{end}", sample.account_key, sample.window),
            provider: sample.provider.clone(),
            window: sample.window.clone(),
            started_at: sample.sampled_at.clone(),
            start_used_percent: sample.used_percent,
            start_resets_at: sample.resets_at.clone(),
            account_key: sample.account_key.clone(),
        });
    } else {
        let index = pos.ok_or("no_active_calibration")?;
        finish_calibration(svc, data_dir, &active[index], &sample)?;
        active.remove(index);
    }
    append_sample(data_dir, &sample).map_err(|_| "io_error")?;
    svc.note_sample_result(Ok(1));
    save_calibrations(data_dir, &active).map_err(|_| "io_error")?;
    Ok(active)
}

fn finish_calibration(
    svc: &QuotaService,
    data_dir: &Path,
    session: &CalibrationSession,
    sample: &QuotaSample,
) -> Result<(), &'static str> {
    let dp = calibration_delta(session, sample)?;
    let start = sample_time(&session.started_at);
    let end = sample_time(&sample.sampled_at);
    let pricing = svc
        .usage
        .query()
        .current_pricing()
        .map_err(|_| "io_error")?;
    let app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let custom = app.quota_estimation_sources.get(&session.account_key);
    let selected_devices = custom
        .filter(|c| !c.devices.is_empty())
        .map(|c| c.devices.clone());
    let allowed_tools: Option<Vec<dm_core::Tool>> = custom
        .filter(|c| !c.tools.is_empty())
        .map(|c| {
            c.tools
                .iter()
                .filter_map(|id| dm_core::Tool::from_id(id))
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());

    let mut entries: Vec<UsageEntry> =
        svc.load_usage_entries_tagged(start, end.saturating_add(1), &pricing)
            .into_iter()
            .filter(|entry| {
                entry.device.as_deref().is_none_or(|dev| {
                    matches_selected_local_device(dev, selected_devices.as_deref())
                })
            })
            .collect();
    for peer in svc
        .usage
        .query()
        .device_visibility()
        .visible_summaries()
        .iter()
    {
        if selected_devices
            .as_deref()
            .is_some_and(|devs| !devs.iter().any(|d| d == &peer.device))
        {
            continue;
        }
        entries.extend(peer.peer_quota_usage_entries(start, end.saturating_add(1)));
    }
    let tokens: f64 = entries
        .iter()
        .filter(|entry| {
            entry.time > start
                && entry.time <= end
                && estimator::belongs_to_provider_with_tools(
                    entry,
                    &sample.provider,
                    &sample.window,
                    allowed_tools.as_deref(),
                )
        })
        .map(UsageEntry::total_tokens)
        .sum();
    if tokens < 10_000.0 {
        return Err("calibration_usage_too_low");
    }
    let previous_end = load_history(data_dir)
        .into_iter()
        .find(|item| item["accountKey"] == session.account_key && item["window"] == session.window)
        .and_then(|item| item["endedAt"].as_str().map(str::to_owned));
    append_history(
        data_dir,
        &json!({
            "id": session.id,
            "provider": session.provider,
            "accountKey": session.account_key,
            "window": session.window,
            "source": "manual-calibration",
            "scope": "local",
            "algorithmVersion": ALGORITHM_VERSION,
            "previousEndAt": previous_end,
            "startedAt": session.started_at,
            "endedAt": sample.sampled_at,
            "startUsedPercent": session.start_used_percent,
            "endUsedPercent": sample.used_percent,
            "deltaPercent": dp,
            "totalTokens": tokens,
        }),
    )
    .map_err(|_| "io_error")
}

pub(super) fn calibration_delta(
    session: &CalibrationSession,
    sample: &QuotaSample,
) -> Result<f64, &'static str> {
    if session.account_key != sample.account_key || session.start_resets_at != sample.resets_at {
        return Err("calibration_window_reset");
    }
    if sample_time(&sample.sampled_at) - sample_time(&session.started_at) < 5 * 60_000 {
        return Err("calibration_too_short");
    }
    let dp = sample.used_percent - session.start_used_percent;
    if dp < 1.0 {
        return Err("calibration_delta_too_low");
    }
    Ok(dp)
}
