use super::{
    ALGORITHM_VERSION, AppSettings, BTreeMap, BTreeSet, CapacitySnapshot, Filter, ProviderQuota,
    QuotaService, RecordPage, UsageEntry, Utc, default_local_device, estimate_capacity_with_tools,
    identity, index, load_samples, matches_account_device, matches_selected_local_device,
    sample_time, session_peer_enabled,
};

fn provider_bucket(provider: &ProviderQuota) -> Option<index::SampleBucket> {
    let account = identity::ingest_account(
        &provider.device,
        &provider.provider,
        &provider.account_key,
        provider.source.as_deref(),
    )
    .ok()?;
    Some(index::SampleBucket::from_account(account))
}

impl QuotaService {
    #[allow(clippy::too_many_lines)]
    pub(super) fn compute_capacities(
        &self,
        providers: &[ProviderQuota],
        device_scope: &str,
    ) -> BTreeMap<String, CapacitySnapshot> {
        let snap = self.usage.snapshot();
        let app_settings = AppSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let enabled = |device: &str| session_peer_enabled(&app_settings, device) != Some(false);
        let eligible = |p: &&ProviderQuota| {
            matches!(p.provider.as_str(), "openai" | "kimi" | "antigravity")
                && !matches!(
                    identity::AccountIdentity::decode(
                        &p.provider,
                        &p.account_key,
                        p.source.as_deref()
                    ),
                    Ok(identity::AccountIdentity::Named { .. })
                )
                && enabled(&p.device)
        };
        let keys: Vec<String> = providers
            .iter()
            .filter(eligible)
            .map(|p| format!("{}:{}:{}", p.device, p.provider, p.account_key))
            .collect();
        if keys.is_empty() {
            return BTreeMap::new();
        }
        let sample_gen = self.current_sample_status().sample_generation;
        let usage_rev = self.usage.status().revision;
        let peer_gen = self
            .usage
            .query()
            .peer_cache()
            .map_or(0, crate::sync::PeerCache::generation);
        let visibility = self.usage.query().visibility_for(&app_settings);
        let visibility_version = visibility.visibility_version();
        let sources_key =
            serde_json::to_string(&app_settings.quota_estimation_sources).unwrap_or_default();
        let pricing = self.usage.query().current_pricing().unwrap_or_default();
        let pricing_key = serde_json::to_string(&pricing).unwrap_or_default();
        let cache_key = format!(
            "v{ALGORITHM_VERSION}|{device_scope}|{sample_gen}|{usage_rev}|{peer_gen}|{visibility_version}|{}|{}|{}",
            keys.join(","),
            pricing_key,
            sources_key
        );
        {
            let guard = self
                .capacity_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.key == cache_key {
                return guard.capacities.clone();
            }
        }
        let mut all_samples = load_samples(&snap.data_dir);
        all_samples.retain(|s| {
            let device = s.device.as_deref().unwrap_or("local");
            enabled(device) && visibility.matches(device, None)
        });
        let peer_summaries: Vec<_> = visibility
            .summaries
            .iter()
            .filter(|peer| enabled(&peer.device) && visibility.is_peer_visible(&peer.device))
            .collect();
        let now_ms = Utc::now().timestamp_millis();

        for peer in &peer_summaries {
            all_samples.extend(peer.peer_quota_samples());
        }
        let sample_index = index::ResolvedSampleIndex::new(all_samples);
        let buckets: BTreeSet<index::SampleBucket> = providers
            .iter()
            .filter(eligible)
            .filter_map(provider_bucket)
            .collect();
        let (min_ms, max_ms) = sample_index
            .samples()
            .filter(|resolved| buckets.contains(&resolved.bucket))
            .map(|resolved| sample_time(&resolved.sample.sampled_at))
            .fold((i64::MAX, i64::MIN), |(lo, hi), t| (lo.min(t), hi.max(t)));

        let local_tagged_records = if min_ms < max_ms {
            self.load_usage_entries_tagged(min_ms, max_ms.saturating_add(1), &pricing)
        } else {
            Vec::new()
        };

        let mut out = BTreeMap::new();
        for p in providers.iter().filter(eligible) {
            if out.contains_key(&p.account_key) {
                continue;
            }
            let Some(bucket) = provider_bucket(p) else {
                continue;
            };
            let custom = app_settings.quota_estimation_sources.get(&p.account_key);
            let selected_devices: Option<Vec<String>> = match custom {
                Some(cfg) if !cfg.devices.is_empty() => Some(cfg.devices.clone()),
                _ if device_scope == "all" => None,
                _ => Some(
                    device_scope
                        .split(',')
                        .map(|s| s.trim().to_owned())
                        .collect(),
                ),
            };
            let allowed_tools: Option<Vec<dm_core::Tool>> = custom
                .filter(|cfg| !cfg.tools.is_empty())
                .map(|cfg| {
                    cfg.tools
                        .iter()
                        .filter_map(|id| dm_core::Tool::from_id(id))
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            let account_devices: Vec<_> = providers
                .iter()
                .filter(eligible)
                .filter(|card| card.provider == p.provider && card.account_key == p.account_key)
                .map(|card| card.device.clone())
                .collect();
            let selected = |device: &str| {
                matches_account_device(Some(device), &account_devices)
                    && selected_devices.as_deref().is_none_or(|devices| {
                        devices.iter().any(|d| visibility.matches(device, Some(d)))
                    })
            };
            let samples: Vec<_> = sample_index
                .samples_for(&bucket)
                .filter(|sample| selected(sample.device.as_deref().unwrap_or("local")))
                .cloned()
                .collect();
            let selected_index = index::ResolvedSampleIndex::new(samples);

            let mut records: Vec<UsageEntry> = local_tagged_records
                .iter()
                .filter(|entry| {
                    matches_account_device(entry.device.as_deref(), &account_devices)
                        && entry.device.as_deref().is_none_or(|dev| {
                            matches_selected_local_device(dev, selected_devices.as_deref())
                        })
                })
                .cloned()
                .collect();

            if min_ms < max_ms {
                for peer in &peer_summaries {
                    if !selected(&peer.device) {
                        continue;
                    }
                    records.extend(peer.peer_quota_usage_entries(min_ms, max_ms.saturating_add(1)));
                }
            }
            records.sort_unstable_by_key(|r| r.time);

            let cap = estimate_capacity_with_tools(
                &p.provider,
                &selected_index,
                &records,
                Some(&bucket),
                now_ms,
                &pricing,
                allowed_tools.as_deref(),
            );
            out.insert(p.account_key.clone(), cap);
        }
        let mut guard = self
            .capacity_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.key = cache_key;
        guard.capacities.clone_from(&out);
        out
    }

    #[allow(clippy::cast_precision_loss)]
    pub(super) fn load_usage_entries_tagged(
        &self,
        from: i64,
        to: i64,
        pricing: &dm_core::PriceSettings,
    ) -> Vec<UsageEntry> {
        let allowed = self.usage.query().device_visibility().visible_sql_devices();
        let filter = Filter {
            empty: allowed.as_ref().is_some_and(Vec::is_empty),
            local_device: allowed.unwrap_or_default(),
            from: Some(from),
            to: Some(to),
            ..Filter::default()
        };
        let query = self.usage.query();
        let mut records = Vec::new();
        let mut position = RecordPage::Offset(0);
        let mut total = None;
        loop {
            let Ok(page) = query
                .reader()
                .records_with_total(&filter, 4096, position, pricing, total)
            else {
                return Vec::new();
            };
            records.extend(page.rows.into_iter().map(|row| {
                UsageEntry {
                    device: Some(
                        row.record
                            .metadata
                            .device
                            .filter(|id| !id.is_empty())
                            .unwrap_or_else(default_local_device),
                    ),
                    time: row.record.time,
                    tool: row.record.tool,
                    model_resolved: row.record.model_resolved,
                    input_other: row.record.tokens.input_other as f64,
                    input_cache_read: row.record.tokens.input_cache_read as f64,
                    input_cache_creation: row.record.tokens.input_cache_creation as f64,
                    output: row.record.tokens.output as f64,
                    cost_cny: row.quote.cost_cny,
                }
            }));
            let Some(cursor) = page.next_cursor else {
                break;
            };
            position = RecordPage::After(cursor);
            total = Some(page.total);
        }
        records
    }
}
