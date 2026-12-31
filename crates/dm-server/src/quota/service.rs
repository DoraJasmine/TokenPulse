use super::collector::{self, CollectContext};
use super::{
    AppSettings, Arc, AsyncMutex, BTreeMap, CachedSnapshot, CancellationToken, Duration,
    FETCH_CACHE_TTL, HTTP_TIMEOUT, Instant, MissedTickBehavior, Mutex, OmpAccountState,
    PEER_QUOTAS_STALE_SECS, PEER_SAMPLES_STALE_SECS, PathBuf, ProviderQuota, QuotaSample,
    QuotaService, RemotePeersState, Result, SAMPLE_INTERVAL, SampleStatus, Tool, UsageState, Utc,
    antigravity, interval, load_disk_cached_providers, load_remote_peers_cache,
    persist_remote_peers_cache, record_auto_samples, sanitize_sample_error, store,
};

impl QuotaService {
    #[must_use]
    pub fn new(usage: UsageState) -> Arc<Self> {
        let store = store::for_dir(&usage.snapshot().data_dir);
        let http = reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("TokenPulse")
            .build()
            .expect("quota HTTP client configuration is valid");
        Arc::new(Self {
            usage,
            http,
            fetch_gate: AsyncMutex::new(()),
            cache: Mutex::new(CachedSnapshot::default()),
            storage: Mutex::new(()),
            sample_status: Mutex::new(SampleStatus::default()),
            remote_peers_cache: Mutex::new(RemotePeersState::default()),
            remote_samples_cache: Mutex::new(BTreeMap::new()),
            kimi_me_cache: Mutex::new(BTreeMap::new()),
            reset_credits_cache: Mutex::new(BTreeMap::new()),
            deepseek_cache: AsyncMutex::new(BTreeMap::new()),
            aliyun_cache: Mutex::new(BTreeMap::new()),
            backoff: super::backoff::BackoffTable::default(),
            omp_accounts: Mutex::new(Vec::new()),
            store,
            sample_index: crate::usage_cache::LoadCache::new(),
            attributed_usage: crate::usage_cache::LoadCache::new(),
        })
    }

    pub fn invalidate_cache(&self) {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.fetched_at = None;
        self.aliyun_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
        self.backoff.clear_prefix("aliyun:");
    }

    pub(crate) fn invalidate_device_cache(&self) {
        self.remote_peers_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .updated_at = None;
        self.remote_samples_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }

    pub(crate) fn store_remote_peers(&self, peers: &[(String, Vec<ProviderQuota>)]) {
        let data_dir = self.usage.snapshot().data_dir;
        {
            let mut guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.loaded_from_disk = true;
            guard.verified_since_boot = true;
            guard.updated_at = Some(Instant::now());
            guard.peers = peers.to_vec();
        }
        persist_remote_peers_cache(&data_dir, peers);
    }

    /// Return cached remote peer quotas immediately (`(peers, needs_background_refresh)`),
    /// loading `<data_dir>/peer-quotas-cache.json` once on cold boot so restarts are instant.
    pub(crate) fn read_cached_remote_peers(&self) -> (Vec<(String, Vec<ProviderQuota>)>, bool) {
        let need_load = {
            let guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            !guard.loaded_from_disk
        };
        if need_load {
            let data_dir = self.usage.snapshot().data_dir;
            let loaded = load_remote_peers_cache(&data_dir);
            let mut guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !guard.loaded_from_disk {
                guard.loaded_from_disk = true;
                if guard.peers.is_empty() {
                    guard.peers = loaded;
                }
            }
        }
        let guard = self
            .remote_peers_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let stale = !guard.verified_since_boot
            || guard
                .updated_at
                .is_none_or(|ts| ts.elapsed() >= Duration::from_secs(PEER_QUOTAS_STALE_SECS));
        (guard.peers.clone(), stale)
    }

    pub(crate) fn read_cached_remote_samples(&self, key: &str) -> Option<(Vec<QuotaSample>, bool)> {
        let guard = self
            .remote_samples_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (ts, list) = guard.get(key)?;
        let stale = ts.elapsed() >= Duration::from_secs(PEER_SAMPLES_STALE_SECS);
        Some((list.clone(), stale))
    }

    pub(crate) fn store_remote_samples(&self, key: String, samples: Vec<QuotaSample>) {
        let mut guard = self
            .remote_samples_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(key, (Instant::now(), samples));
        if guard.len() > 64 {
            let oldest_key = guard
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                guard.remove(&k);
            }
        }
    }

    pub async fn run_sampler(self: Arc<Self>, shutdown: CancellationToken) {
        let mut ticker = interval(SAMPLE_INTERVAL);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        ticker.tick().await;
        tokio::select! {
            () = shutdown.cancelled() => return,
            () = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
        loop {
            self.sample_once(false).await;
            tokio::select! {
                () = shutdown.cancelled() => break,
                _ = ticker.tick() => {}
            }
        }
    }

    /// Read the most recent cached provider snapshots without triggering network requests or writes.
    pub async fn read_cached_providers(&self) -> Vec<ProviderQuota> {
        self.cached_provider_views().await.0
    }

    // Keep disk-only metadata available to consumption without counting old
    // accounts as active providers or reading the same files twice.
    pub(super) async fn cached_provider_views(&self) -> (Vec<ProviderQuota>, Vec<ProviderQuota>) {
        let mut providers = {
            let cache = self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            cache.providers.clone()
        };
        let snap = self.usage.snapshot();
        tokio::task::spawn_blocking(move || {
            let disk = load_disk_cached_providers(&snap.data_dir);
            let agy_roots: Vec<PathBuf> = snap
                .source_roots
                .get(&Tool::Antigravity)
                .into_iter()
                .flatten()
                .map(PathBuf::from)
                .collect();
            let kettu_labels = crate::usage_paths::kettu_agent_labels();
            if providers.is_empty() {
                let mut current: Vec<ProviderQuota> = disk
                    .iter()
                    .filter(|quota| {
                        quota.account_state.is_none()
                            || quota.account_state.as_deref() == Some("current")
                    })
                    .cloned()
                    .collect();
                antigravity::enrich_sandbox_labels(
                    &mut current,
                    &snap.data_dir,
                    &agy_roots,
                    &kettu_labels,
                );
                return (current, disk);
            }
            let placeholder = |p: &ProviderQuota| {
                !p.available
                    && p.provider == "antigravity"
                    && p.account_key == "antigravity:default"
            };
            let identified = |q: &ProviderQuota| {
                q.provider == "antigravity"
                    && q.account_key != "antigravity:default"
                    && q.account_state.is_none()
            };
            let recover_hubs = providers.iter().any(placeholder) && disk.iter().any(identified);
            providers.retain_mut(|p| {
                if recover_hubs && placeholder(p) {
                    return false;
                }
                // CLI snapshots must still match the current credential fingerprint.
                if p.source.as_deref() == Some("agy-cli") && p.available {
                    let Some(current) = antigravity::cached_cli_for_account(
                        &snap.data_dir,
                        &agy_roots,
                        &p.account_key,
                    ) else {
                        return false;
                    };
                    *p = current;
                }
                if let Some(q) = disk
                    .iter()
                    .find(|q| q.provider == p.provider && q.account_key == p.account_key)
                {
                    if !p.available {
                        p.clone_from(q);
                    } else if p.plan_type.is_none() && p.account_key != "antigravity:default" {
                        p.plan_type.clone_from(&q.plan_type);
                    }
                }
                true
            });
            if recover_hubs {
                for q in disk.iter().filter(|q| identified(q)) {
                    if !providers
                        .iter()
                        .any(|p| p.provider == q.provider && p.account_key == q.account_key)
                    {
                        providers.push(q.clone());
                    }
                }
            }
            antigravity::enrich_sandbox_labels(
                &mut providers,
                &snap.data_dir,
                &agy_roots,
                &kettu_labels,
            );
            (providers, disk)
        })
        .await
        .unwrap_or_default()
    }

    pub(super) fn current_sample_status(&self) -> SampleStatus {
        self.sample_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// How the readings omp recorded were resolved in the last sampling round.
    pub(crate) fn omp_accounts(&self) -> Vec<OmpAccountState> {
        self.omp_accounts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(super) fn note_sample_result(&self, result: Result<usize>) {
        let mut status = self
            .sample_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match result {
            Ok(_) => {
                status.last_sampled_at = Some(Utc::now().to_rfc3339());
                status.last_error = None;
            }
            Err(err) => {
                status.last_error = Some(sanitize_sample_error(&err));
            }
        }
    }

    async fn refresh_antigravity_only(&self) -> Vec<ProviderQuota> {
        let snap = self.usage.snapshot();
        let app = AppSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let antigravity_roots: Vec<PathBuf> = snap
            .source_roots
            .get(&Tool::Antigravity)
            .into_iter()
            .flatten()
            .map(PathBuf::from)
            .collect();
        let refreshed = antigravity::fetch_all(
            &snap.data_dir,
            antigravity_roots,
            app.enable_agy_cli_quota,
            false,
        )
        .await;
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        replace_antigravity_in_place(&mut cache.providers, refreshed);
        cache.providers.clone()
    }

    pub async fn current_providers(self: &Arc<Self>, force: bool) -> Vec<ProviderQuota> {
        let _gate = self.fetch_gate.lock().await;
        if !force {
            let (cached_providers, cache_fresh, has_agy_cli) = {
                let cache = self
                    .cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let fresh = cache
                    .fetched_at
                    .is_some_and(|t| t.elapsed() < FETCH_CACHE_TTL);
                let has_cli = fresh
                    && cache
                        .providers
                        .iter()
                        .any(|p| p.source.as_deref() == Some("agy-cli"));
                (cache.providers.clone(), fresh, has_cli)
            };
            if cache_fresh && !has_agy_cli {
                return cached_providers;
            }
            if has_agy_cli {
                return self.refresh_antigravity_only().await;
            }
        }

        let snap = self.usage.snapshot();
        let app = AppSettings::load_from_dir(&snap.data_dir).unwrap_or_default();
        let codex_roots: Vec<PathBuf> = snap
            .source_roots
            .get(&Tool::Codex)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let kimi_roots: Vec<PathBuf> = snap
            .source_roots
            .get(&Tool::KimiCode)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let roots_of = |tool: Tool| -> Vec<PathBuf> {
            snap.source_roots
                .get(&tool)
                .into_iter()
                .flatten()
                .map(PathBuf::from)
                .collect()
        };
        let antigravity_roots = roots_of(Tool::Antigravity);
        let omp_roots = roots_of(Tool::Omp);
        let zcode_roots = roots_of(Tool::Zcode);
        let dsh_roots = roots_of(Tool::Dsh);

        let ctx = Arc::new(CollectContext {
            data_dir: snap.data_dir.clone(),
            codex_roots,
            kimi_roots,
            antigravity_roots,
            omp_roots,
            zcode_roots,
            dsh_roots,
            app,
            force,
        });
        let collection = collector::collect(self, &ctx).await;
        let providers = collection.cards;
        *self
            .omp_accounts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = collection.omp_accounts;
        {
            let mut cache = self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            cache.fetched_at = Some(Instant::now());
            cache.providers.clone_from(&providers);
        }
        providers
    }

    pub(super) async fn sample_once(self: &Arc<Self>, force: bool) -> Vec<ProviderQuota> {
        let providers = self.current_providers(force).await;
        if self.usage.is_legacy() {
            return providers;
        }
        let data_dir = self.usage.snapshot().data_dir;
        let svc = Arc::clone(self);
        let to_store = providers.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let _guard = svc
                .storage
                .lock()
                .map_err(|_| anyhow::anyhow!("quota storage lock poisoned"))?;
            record_auto_samples(&data_dir, &to_store)
        })
        .await;
        match outcome {
            Ok(result) => self.note_sample_result(result),
            Err(_) => self.note_sample_result(Err(anyhow::anyhow!("quota sampler task failed"))),
        }
        providers
    }
}

/// Swap the cached Antigravity cards for freshly fetched ones at the slot the first old card
/// occupied, so the fast Antigravity-only refresh never reorders the quota page.
fn replace_antigravity_in_place(providers: &mut Vec<ProviderQuota>, refreshed: Vec<ProviderQuota>) {
    let insert_at = providers.iter().position(|p| p.provider == "antigravity");
    providers.retain(|p| p.provider != "antigravity");
    match insert_at {
        Some(idx) => {
            providers.splice(idx..idx, refreshed);
        }
        None => providers.extend(refreshed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(provider: &str, account_key: &str) -> ProviderQuota {
        ProviderQuota {
            provider: provider.to_owned(),
            tool: provider.to_owned(),
            label: provider.to_owned(),
            available: true,
            reason: None,
            source: None,
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            account_key: account_key.to_owned(),
            fetched_at: None,
            windows: Vec::new(),
            balances: None,
            device: "local".to_owned(),
            device_label: "local".to_owned(),
            account_state: None,
            transport_source: None,
            freshness: None,
            last_error: None,
        }
    }

    fn keys(providers: &[ProviderQuota]) -> Vec<&str> {
        providers.iter().map(|p| p.account_key.as_str()).collect()
    }

    #[test]
    fn antigravity_refresh_keeps_card_position() {
        let mut providers = vec![
            card("codex", "codex:a"),
            card("antigravity", "antigravity:old1"),
            card("claude", "claude:a"),
            card("antigravity", "antigravity:old2"),
            card("kimi", "kimi:a"),
        ];
        replace_antigravity_in_place(
            &mut providers,
            vec![
                card("antigravity", "antigravity:new1"),
                card("antigravity", "antigravity:new2"),
            ],
        );
        assert_eq!(
            keys(&providers),
            [
                "codex:a",
                "antigravity:new1",
                "antigravity:new2",
                "claude:a",
                "kimi:a"
            ]
        );
    }

    #[test]
    fn antigravity_refresh_appends_when_no_previous_cards() {
        let mut providers = vec![card("codex", "codex:a")];
        replace_antigravity_in_place(&mut providers, vec![card("antigravity", "antigravity:x")]);
        assert_eq!(keys(&providers), ["codex:a", "antigravity:x"]);

        replace_antigravity_in_place(&mut providers, Vec::new());
        assert_eq!(keys(&providers), ["codex:a"]);
    }
}
