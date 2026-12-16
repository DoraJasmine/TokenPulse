use super::{
    AppSettings, AppState, Arc, BTreeMap, BTreeSet, Deserialize, IntoResponse, Json,
    PEER_QUOTAS_CACHE_FILE, Path, PathBuf, ProviderQuota, Query, Response, Serialize, State,
    StatusCode, Utc, Value, Write, antigravity, default_local_device, default_local_device_label,
    fs, json, load_calibrations, quota_path_matches, store,
};
#[cfg(test)]
use super::{QuotaSample, sample_device_label, sample_time};

pub(super) fn estimator_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("quota-estimator")
}

pub(super) fn read_cached_provider(path: &Path, account_key: &str) -> Option<ProviderQuota> {
    store::read_cached_provider(path, account_key)
}

pub(super) fn write_cached_provider(path: &Path, quota: &ProviderQuota) {
    store::write_cached_provider(path, quota);
}

pub(super) fn write_cached_provider_with_lane(path: &Path, quota: &ProviderQuota, lane: &str) {
    store::write_cached_provider_with_lane(path, quota, lane);
}

/// Validates `(provider, account_key)` for the verified historical account archive.
/// Rejects default/unverified keys and any path-traversal characters.
pub(super) fn verified_archive_slot(
    provider: &str,
    account_key: &str,
) -> Option<(&'static str, String)> {
    let key = account_key.trim();
    match provider.trim() {
        "antigravity" => {
            let suffix = key.strip_prefix("antigravity:")?;
            if suffix.len() == 16 && suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
                Some(("antigravity", suffix.to_ascii_lowercase()))
            } else {
                None
            }
        }
        "openai" => {
            let suffix = key.strip_prefix("openai:")?;
            if !suffix.is_empty()
                && suffix.len() <= 64
                && suffix != "default"
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                Some(("openai", suffix.to_ascii_lowercase()))
            } else {
                None
            }
        }
        "kimi" => {
            let suffix = key.strip_prefix("kimi:")?;
            if !suffix.is_empty()
                && suffix.len() <= 64
                && suffix != "default"
                && !suffix.contains("..")
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            {
                Some(("kimi", suffix.to_ascii_lowercase()))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Persists a verified live provider snapshot into `quota-accounts/{provider}/{hash}.json`
/// so previously observed accounts survive account switches as read-only historical cards.
pub(super) fn archive_verified_provider(data_dir: &Path, quota: &ProviderQuota) {
    if verified_archive_slot(&quota.provider, &quota.account_key).is_some() {
        store::archive_provider(data_dir, quota);
    }
}

fn read_archived_providers(data_dir: &Path) -> Vec<ProviderQuota> {
    store::providers(data_dir)
        .into_iter()
        .filter(|quota| {
            verified_archive_slot(&quota.provider, &quota.account_key).is_some()
                && quota.available
                && !quota.windows.is_empty()
        })
        .collect()
}

pub(super) fn collect_historical_providers(
    data_dir: &Path,
    active_providers: &[ProviderQuota],
    device_filter: Option<&str>,
    provider_filter: Option<&str>,
    account_key_filter: Option<&str>,
) -> Vec<ProviderQuota> {
    // Historical archives belong to local disk; respect explicit non-local device filters.
    if let Some(dev) = device_filter
        && dev != "local"
    {
        return Vec::new();
    }

    let mut active_accounts = BTreeSet::new();
    let mut active_providers_present = BTreeSet::new();
    for p in active_providers {
        if p.available {
            active_accounts.insert((p.provider.clone(), p.account_key.clone()));
            if p.device == "local" {
                active_providers_present.insert(p.provider.clone());
            }
        }
    }

    let mut merged: Vec<ProviderQuota> = Vec::new();
    let mut candidates = read_archived_providers(data_dir);
    candidates.extend(antigravity::read_all_antigravity_caches(data_dir));

    for mut candidate in candidates {
        if verified_archive_slot(&candidate.provider, &candidate.account_key).is_none()
            || !candidate.available
            || candidate.windows.is_empty()
        {
            continue;
        }
        candidate.device = default_local_device();
        candidate.device_label = default_local_device_label();

        if provider_filter.is_some_and(|tool| !quota_path_matches(&candidate.provider, tool)) {
            continue;
        }
        if account_key_filter.is_some_and(|key| candidate.account_key != key) {
            continue;
        }
        if active_accounts.contains(&(candidate.provider.clone(), candidate.account_key.clone())) {
            continue;
        }

        if let Some(existing) = merged.iter_mut().find(|old| {
            old.provider == candidate.provider && old.account_key == candidate.account_key
        }) {
            if candidate.fetched_at > existing.fetched_at {
                let fallback_plan = existing.plan_type.clone();
                *existing = candidate;
                if existing.plan_type.is_none() {
                    existing.plan_type = fallback_plan;
                }
            } else if existing.plan_type.is_none() {
                existing.plan_type = candidate.plan_type;
            }
        } else {
            merged.push(candidate);
        }
    }

    for item in &mut merged {
        match item.account_state.as_deref() {
            Some("switched") => item.reason = Some("historical_switched".to_owned()),
            Some("signed-out") => item.reason = Some("not_signed_in".to_owned()),
            Some("cached") => item.reason = Some("stale".to_owned()),
            _ if active_providers_present.contains(&item.provider) => {
                item.account_state = Some("switched".to_owned());
                item.reason = Some("historical_switched".to_owned());
            }
            _ => {
                item.account_state = Some("cached".to_owned());
                item.reason = Some("stale".to_owned());
            }
        }
    }

    merged.sort_by(|a, b| {
        b.fetched_at
            .cmp(&a.fetched_at)
            .then_with(|| a.provider.cmp(&b.provider))
            .then_with(|| a.account_key.cmp(&b.account_key))
    });
    merged
}

pub(super) fn remove_archived_provider(
    data_dir: &Path,
    provider: &str,
    account_key: &str,
) -> usize {
    store::remove_account(data_dir, provider, account_key).unwrap_or(0)
}

pub(super) fn write_cache(path: &Path, quota: &impl Serialize) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    // A unique sibling avoids collisions between refreshes. persist atomically
    // replaces an existing file on Windows too, and drop cleans up failed writes.
    let Ok(mut tmp) = tempfile::NamedTempFile::new_in(parent) else {
        return;
    };
    if serde_json::to_writer_pretty(&mut tmp, quota).is_ok() && tmp.flush().is_ok() {
        let _ = tmp.persist(path);
    }
}

#[derive(Default, Deserialize)]
pub struct QuotaQuery {
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
    pub device: Option<String>,
    #[serde(rename = "deviceScope")]
    pub device_scope: Option<String>,
}

#[cfg(test)]
pub(super) fn dedupe_samples(samples: &mut Vec<QuotaSample>) {
    samples.sort_by_key(|s| sample_time(&s.sampled_at));
    let mut seen = BTreeSet::new();
    samples.retain(|s| {
        seen.insert((
            s.provider.clone(),
            s.account_key.clone(),
            s.window.clone(),
            sample_time(&s.sampled_at),
            sample_device_label(s).to_owned(),
        ))
    });
}

pub(super) fn load_remote_peers_cache(data_dir: &Path) -> Vec<(String, Vec<ProviderQuota>)> {
    let path = data_dir.join(PEER_QUOTAS_CACHE_FILE);
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    serde_json::from_slice::<Vec<(String, Vec<ProviderQuota>)>>(&bytes).unwrap_or_default()
}

pub(super) fn persist_remote_peers_cache(data_dir: &Path, peers: &[(String, Vec<ProviderQuota>)]) {
    if fs::create_dir_all(data_dir).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec(peers) else {
        return;
    };
    let path = data_dir.join(PEER_QUOTAS_CACHE_FILE);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = data_dir.join(format!(".{PEER_QUOTAS_CACHE_FILE}.{stamp}.tmp"));
    if fs::write(&tmp, &bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

pub(super) fn spawn_background_peer_quota_refresh(state: &Arc<AppState>) {
    let key = format!("peer-quotas:{}", state.usage.snapshot().data_dir.display());
    let Some(guard) = crate::extensions::cache::try_begin_refresh(key) else {
        return;
    };
    let bg_state = Arc::clone(state);
    tokio::spawn(async move {
        let _guard = guard;
        let fetched = bg_state.remote_node.fetch_peer_quotas(false).await;
        if !fetched.is_empty() {
            bg_state.quota.store_remote_peers(&fetched);
        }
    });
}

#[allow(clippy::too_many_lines)]
async fn build_quota_response(
    state: Arc<AppState>,
    local_providers: Vec<ProviderQuota>,
    params: QuotaQuery,
    refresh: bool,
) -> Response {
    let configured_remote_names = state.remote_node.configured_peer_names();
    let configured_set: BTreeSet<String> = configured_remote_names.iter().cloned().collect();
    let remote_peers = if refresh {
        let fetched = state.remote_node.fetch_peer_quotas(true).await;
        if !fetched.is_empty() || configured_set.is_empty() {
            state.quota.store_remote_peers(&fetched);
        }
        fetched
    } else {
        let (mut cached, needs_refresh) = state.quota.read_cached_remote_peers();
        cached.retain(|(dev, _)| configured_set.contains(dev));
        if needs_refresh && !configured_remote_names.is_empty() {
            spawn_background_peer_quota_refresh(&state);
        }
        cached
    };
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;
    let sample_status = svc.current_sample_status();
    let device_filter = params
        .device
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
        .map(str::to_owned);
    let device_scope = params
        .device_scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("all")
        .to_owned();

    match tokio::task::spawn_blocking(move || {
        let visibility = svc.usage.query().device_visibility();
        let mut device_map: BTreeMap<String, (String, &'static str)> = BTreeMap::new();
        device_map.insert("local".to_owned(), ("本机".to_owned(), "local"));
        for name in configured_remote_names {
            if !visibility.is_peer_visible(&name) {
                continue;
            }
            device_map
                .entry(name.clone())
                .or_insert((name, "remote-node"));
        }

        let mut providers = local_providers;
        let mut seen_peer_keys = BTreeSet::new();
        let mut live_antigravity = BTreeSet::new();
        for (dev, list) in remote_peers {
            if !visibility.is_peer_visible(&dev) {
                continue;
            }
            device_map.insert(dev.clone(), (dev.clone(), "remote-node"));
            for p in list {
                if p.provider == "antigravity" && p.available && p.reason.is_none() {
                    live_antigravity.insert(dev.clone());
                }
                if seen_peer_keys.insert((dev.clone(), p.provider.clone(), p.account_key.clone())) {
                    providers.push(p);
                }
            }
        }
        for summary in visibility.visible_summaries().iter() {
            device_map
                .entry(summary.device.clone())
                .or_insert_with(|| (summary.device.clone(), "sync"));
            for p in summary.peer_provider_quotas() {
                // The saved summary can still contain a previous IDE login.
                if p.provider == "antigravity" && live_antigravity.contains(&summary.device) {
                    continue;
                }
                if seen_peer_keys.insert((
                    summary.device.clone(),
                    p.provider.clone(),
                    p.account_key.clone(),
                )) {
                    providers.push(p);
                }
            }
        }

        providers.retain(|p| {
            visibility.matches(&p.device, device_filter.as_deref())
                && params
                    .provider
                    .as_deref()
                    .is_none_or(|tool| quota_path_matches(&p.provider, tool))
                && params
                    .account_key
                    .as_deref()
                    .is_none_or(|key| p.account_key == key)
        });

        let historical_providers = collect_historical_providers(
            &data_dir,
            &providers,
            device_filter.as_deref(),
            params.provider.as_deref(),
            params.account_key.as_deref(),
        );
        let capacity = svc.compute_capacities(&providers, &device_scope);
        let calibrations = load_calibrations(&data_dir);
        let mut app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        for config in app.quota_estimation_sources.values_mut() {
            config
                .devices
                .retain(|device| visibility.matches(device, None));
        }
        let observed_at = providers
            .iter()
            .filter_map(|p| p.fetched_at.as_deref())
            .max()
            .map(str::to_owned);
        let mut devices = Vec::with_capacity(device_map.len());
        if let Some((label, source)) = device_map.remove("local") {
            devices.push(json!({ "id": "local", "label": label, "source": source }));
        }
        for (id, (label, source)) in device_map {
            devices.push(json!({ "id": id, "label": label, "source": source }));
        }
        let available_tools: Vec<Value> = dm_collect::SOURCES
            .iter()
            .map(|src| json!({ "id": src.tool.id(), "label": src.tool.label() }))
            .collect();
        let (hidden_quota_cards, hidden_historical_quota_cards) =
            store::hidden_cards(&data_dir).unwrap_or_default();
        json!({
            "fetchedAt": observed_at.unwrap_or_else(|| Utc::now().to_rfc3339()),
            "lastSampledAt": sample_status.last_sampled_at,
            "sampleError": sample_status.last_error,
            "devices": devices,
            "availableTools": available_tools,
            "estimationSources": app.quota_estimation_sources,
            "deviceScope": device_scope,
            "providers": providers,
            "historicalProviders": historical_providers,
            "capacity": capacity,
            "activeCalibrations": calibrations,
            "hiddenQuotaCards": hidden_quota_cards,
            "hiddenHistoricalQuotaCards": hidden_historical_quota_cards,
        })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "quota_unavailable" })),
        )
            .into_response(),
    }
}

/// Pure read-only quota snapshot endpoint (no external network requests or sample writes).
pub async fn quota_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<QuotaQuery>,
) -> Response {
    let providers = state.quota.read_cached_providers().await;
    build_quota_response(state, providers, params, false).await
}

/// Explicit official quota refresh endpoint (triggers network fetch and sample persistence).
pub async fn quota_refresh_post(
    State(state): State<Arc<AppState>>,
    Query(params): Query<QuotaQuery>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let providers = state.quota.sample_once(true).await;
    build_quota_response(state, providers, params, true).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveHistoricalQuotaRequest {
    pub provider: String,
    pub account_key: String,
}

/// Deletes an archived historical account snapshot JSON without touching samples, sessions, or credentials.
pub async fn quota_historical_remove_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RemoveHistoricalQuotaRequest>,
) -> Response {
    if state.usage.is_legacy() {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "read_only" }))).into_response();
    }
    let Some((canonical_provider, _)) = verified_archive_slot(&req.provider, &req.account_key)
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_historical_account" })),
        )
            .into_response();
    };
    let account_key = req.account_key.trim().to_owned();
    let active_providers = state.quota.read_cached_providers().await;
    if active_providers
        .iter()
        .any(|p| p.available && p.provider == canonical_provider && p.account_key == account_key)
    {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "account_currently_active" })),
        )
            .into_response();
    }

    let data_dir = state.usage.snapshot().data_dir;
    let card_id = format!("{canonical_provider}::{account_key}");
    match tokio::task::spawn_blocking(move || {
        let removed = remove_archived_provider(&data_dir, canonical_provider, &account_key);
        let _ = AppSettings::update_in_dir(&data_dir, |app| {
            app.hidden_historical_quota_cards
                .retain(|entry| entry != &card_id);
            Ok(())
        });
        removed
    })
    .await
    {
        Ok(removed) => Json(json!({ "ok": true, "removed": removed > 0 })).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "remove_failed" })),
        )
            .into_response(),
    }
}
