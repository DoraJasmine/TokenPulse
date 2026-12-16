use super::{
    AppSettings, Arc, AsyncMutex, BTreeMap, CachedSnapshot, CancellationToken, CapacityCache,
    Duration, FETCH_CACHE_TTL, HTTP_TIMEOUT, Instant, MissedTickBehavior, Mutex,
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
            capacity_cache: Mutex::new(CapacityCache::default()),
            remote_peers_cache: Mutex::new(RemotePeersState::default()),
            remote_samples_cache: Mutex::new(BTreeMap::new()),
            kimi_me_cache: Mutex::new(BTreeMap::new()),
            reset_credits_cache: Mutex::new(BTreeMap::new()),
            _store: store,
        })
    }

    pub(crate) fn sync_hidden_cards(&self, active: &[String], historical: &[String]) -> Result<()> {
        store::sync_hidden(&self.usage.snapshot().data_dir, active, historical)
    }

    pub fn invalidate_cache(&self) {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.fetched_at = None;
    }

    pub(crate) fn invalidate_device_cache(&self) {
        self.capacity_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .key
            .clear();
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
        let to_persist = {
            let mut guard = self
                .remote_peers_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.loaded_from_disk = true;
            guard.verified_since_boot = true;
            guard.updated_at = Some(Instant::now());
            guard.peers = peers.to_vec();
            guard.peers.clone()
        };
        persist_remote_peers_cache(&data_dir, &to_persist);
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
            let providers = self.sample_once(false).await;
            // Pre-warm capacity estimation cache in the background so opening QuotaPage is instant.
            let svc = Arc::clone(&self);
            let _ = tokio::task::spawn_blocking(move || {
                let (remote_peers, _) = svc.read_cached_remote_peers();
                let mut all = providers;
                let visibility = svc.usage.query().device_visibility();
                for (name, list) in remote_peers {
                    if visibility.is_peer_visible(&name) {
                        all.extend(list);
                    }
                }
                let _ = svc.compute_capacities(&all, "all");
            })
            .await;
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
            if providers.is_empty() {
                let current = disk
                    .iter()
                    .filter(|quota| {
                        quota.account_state.is_none()
                            || quota.account_state.as_deref() == Some("current")
                    })
                    .cloned()
                    .collect();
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
                    let Some(current) = antigravity::cached_cli(&snap.data_dir) else {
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

    pub(super) fn note_sample_result(&self, result: Result<usize>) {
        let mut status = self
            .sample_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match result {
            Ok(written) => {
                status.last_sampled_at = Some(Utc::now().to_rfc3339());
                status.last_error = None;
                if written > 0 {
                    status.sample_generation = status.sample_generation.saturating_add(1);
                }
            }
            Err(err) => {
                status.last_error = Some(sanitize_sample_error(&err));
            }
        }
    }

    pub async fn current_providers(&self, force: bool) -> Vec<ProviderQuota> {
        let _gate = self.fetch_gate.lock().await;
        if !force {
            let cache = self
                .cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache
                .fetched_at
                .is_some_and(|t| t.elapsed() < FETCH_CACHE_TTL)
                && !cache
                    .providers
                    .iter()
                    .any(|p| p.source.as_deref() == Some("agy-cli"))
            {
                return cache.providers.clone();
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
        let antigravity_roots = snap
            .source_roots
            .get(&Tool::Antigravity)
            .into_iter()
            .flatten()
            .map(PathBuf::from)
            .collect();

        let (codex, kimi, extra_kimi, antigravity) = tokio::join!(
            self.fetch_codex(&snap.data_dir, &codex_roots, app.codex_quota_oauth),
            self.fetch_kimi(&snap.data_dir, &kimi_roots, &app.kimi_api_key),
            futures_util::future::join_all(
                app.kimi_quota_accounts
                    .iter()
                    .filter(|(_, account)| !account.api_key.is_empty())
                    .map(|(key, account)| {
                        self.fetch_named_kimi_account(
                            &snap.data_dir,
                            &account.api_key,
                            format!("kimi:{key}"),
                            format!("Kimi Code · {}", account.label),
                        )
                    })
            ),
            antigravity::fetch_all(
                &snap.data_dir,
                antigravity_roots,
                app.enable_agy_cli_quota,
                force,
            ),
        );
        let mut providers = vec![codex, kimi];
        providers.extend(antigravity);
        providers.extend(extra_kimi);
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
