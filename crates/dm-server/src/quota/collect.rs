use super::{
    BTreeMap, CODEX_RESET_CREDITS_URL, CODEX_WHAM_URL, DateTime, Days, Digest, Duration, Engine,
    File, Instant, KIMI_ME_CACHE_TTL, KIMI_USAGES_URL, KimiMeInfo, Path, PathBuf, ProviderQuota,
    QuotaService, QuotaWindow, RESET_CREDITS_TTL, Read, ResetCreditDetailState, ResetCreditExpiry,
    ResetCredits, Result, Seek, SeekFrom, Sha256, URL_SAFE_NO_PAD, Utc, Value,
    archive_verified_provider, default_local_device, default_local_device_label, fs, kimi_auth,
    read_cached_provider, registry, write_cached_provider,
};

fn unavailable_codex(account_key: String, label: String, reason: String) -> ProviderQuota {
    ProviderQuota {
        provider: "openai".to_owned(),
        tool: "codex".to_owned(),
        label,
        available: false,
        reason: Some(reason),
        source: None,
        plan_type: None,
        credits_balance: None,
        reset_credits: None,
        account_key,
        fetched_at: None,
        windows: Vec::new(),
        device: default_local_device(),
        device_label: default_local_device_label(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    }
}

impl QuotaService {
    pub(super) async fn fetch_codex(
        &self,
        data_dir: &Path,
        roots: &[PathBuf],
        use_oauth: bool,
    ) -> Vec<ProviderQuota> {
        let roots_owned = roots.to_vec();
        let auths = tokio::task::spawn_blocking(move || {
            let mut found = Vec::new();
            let mut seen_keys = std::collections::BTreeSet::new();
            for root in roots_owned {
                if let Some(auth) = read_codex_auth(&root) {
                    let key = codex_account_key(Some(&auth));
                    if seen_keys.insert(key.clone()) {
                        found.push((auth, key));
                    }
                }
            }
            found
        })
        .await
        .unwrap_or_default();

        if use_oauth && !auths.is_empty() {
            let multi_account = auths.len() > 1;
            let mut cards = Vec::with_capacity(auths.len());
            for (idx, (auth, account_key)) in auths.into_iter().enumerate() {
                let label = if idx == 0 {
                    "Codex (OpenAI)".to_owned()
                } else {
                    format!("Codex · 账号 {}", idx + 1)
                };
                match self
                    .fetch_codex_wham(data_dir, Some(&auth), &account_key, multi_account)
                    .await
                {
                    Ok(mut wham) => {
                        if idx > 0 && wham.label == "Codex (OpenAI)" {
                            wham.label = label;
                        }
                        cards.push(wham);
                    }
                    Err(reason) => {
                        let card = read_cached_provider(data_dir, &account_key).map_or_else(
                            || unavailable_codex(account_key, label, reason.clone()),
                            |mut cached| {
                                cached.reason = Some(format!("cached_{reason}"));
                                cached.last_error = Some(reason.clone());
                                cached
                            },
                        );
                        cards.push(card);
                    }
                }
            }
            if cards.iter().any(|c| c.available) {
                return cards;
            }
            let roots_owned = roots.to_vec();
            if let Ok(Ok(rollouts)) =
                tokio::task::spawn_blocking(move || scan_codex_rollout_roots(&roots_owned)).await
            {
                return rollouts;
            }
            return cards;
        }

        let account_key = auths
            .first()
            .map_or_else(|| "openai:default".to_owned(), |(_, key)| key.clone());
        let oauth_reason = if use_oauth {
            "not_signed_in"
        } else {
            "oauth_disabled_no_rollout"
        };
        let roots_owned = roots.to_vec();
        let rollout = tokio::task::spawn_blocking(move || scan_codex_rollout_roots(&roots_owned))
            .await
            .unwrap_or(Err("rollout_read_failed"));
        let reason = match rollout {
            Ok(qs) => return qs,
            Err("rollout_empty") if !use_oauth || oauth_reason == "not_signed_in" => {
                "rollout_empty"
            }
            Err("rollout_read_failed") => "rollout_read_failed",
            Err(_) => oauth_reason,
        };
        if let Some(mut cached) = read_cached_provider(data_dir, &account_key) {
            cached.reason = Some(format!("cached_{reason}"));
            cached.last_error = Some(reason.to_owned());
            return vec![cached];
        }
        vec![unavailable_codex(
            account_key,
            "Codex (OpenAI)".to_owned(),
            reason.to_owned(),
        )]
    }

    async fn fetch_codex_wham(
        &self,
        data_dir: &Path,
        auth: Option<&CodexAuth>,
        account_key: &str,
        multi_account: bool,
    ) -> Result<ProviderQuota, String> {
        let quota = self
            .fetch_codex_wham_at(
                data_dir,
                account_key,
                auth.ok_or("not_signed_in")?,
                CODEX_WHAM_URL,
                CODEX_RESET_CREDITS_URL,
                Duration::from_secs(5),
            )
            .await?;
        if multi_account {
            let lane_id = format!("codex-wham:{}", quota.account_key);
            super::write_cached_provider_with_lane(data_dir, &quota, &lane_id);
        }
        Ok(quota)
    }

    pub(super) async fn fetch_codex_wham_at(
        &self,
        data_dir: &Path,
        account_key: &str,
        auth: &CodexAuth,
        usage_url: &str,
        detail_url: &str,
        detail_timeout: Duration,
    ) -> Result<ProviderQuota, String> {
        let request = |url: &str| {
            let mut req = self.http.get(url).bearer_auth(&auth.access_token);
            if let Some(acct) = &auth.account_id {
                req = req.header("ChatGPT-Account-Id", acct);
            }
            req
        };
        let body = fetch_quota_json(request(usage_url)).await?;
        let now = Utc::now();
        let mut quota = parse_codex_wham_at(&body, account_key, now).ok_or("empty")?;
        if let Some(credits) = quota.reset_credits.as_mut() {
            self.enrich_reset_credits(
                account_key,
                credits,
                now,
                request(detail_url).timeout(detail_timeout),
            )
            .await;
        }
        write_cached_provider(data_dir, &quota);
        archive_verified_provider(data_dir, &quota);
        Ok(quota)
    }

    async fn enrich_reset_credits(
        &self,
        account_key: &str,
        credits: &mut ResetCredits,
        now: DateTime<Utc>,
        request: reqwest::RequestBuilder,
    ) {
        use ResetCreditDetailState::{Available, SignInExpired, Unavailable};
        // Never share detail across logins when the account has no verified identity.
        let cacheable = account_key != "openai:default";
        if cacheable {
            let mut cache = self
                .reset_credits_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((at, cached)) = cache.get(account_key)
                && at.elapsed() < RESET_CREDITS_TTL
                && cached.available_count == credits.available_count
                && cached.detail_state == Available
            {
                credits.clone_from(cached);
                credits.observed_at = now.to_rfc3339();
                credits.expiring_within_7d = Some(credits.expiring_soon(now));
                return;
            }
            // Invalidate on any count change, including a transition through zero.
            cache.remove(account_key);
        }
        if credits.available_count == 0 {
            return;
        }
        credits.detail_state = match fetch_quota_json(request).await {
            Ok(body) => credits.apply_detail(&body, now).unwrap_or(Unavailable),
            Err(reason) if matches!(reason.as_str(), "http_401" | "http_403") => SignInExpired,
            Err(_) => Unavailable,
        };
        if cacheable && credits.detail_state == Available {
            let mut cache = self
                .reset_credits_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache.len() >= 32
                && let Some(oldest) = cache
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone())
            {
                cache.remove(&oldest);
            }
            cache.insert(account_key.to_owned(), (Instant::now(), credits.clone()));
        }
    }

    async fn fetch_kimi_me(&self, usage_url: &str, bearer: &str) -> KimiMeInfo {
        let me_url = kimi_me_url(usage_url);
        let cache_key = hex::encode(Sha256::digest(format!("{me_url}\n{bearer}").as_bytes()));
        if let Some(hit) = self
            .kimi_me_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&cache_key)
            .filter(|(ts, _)| ts.elapsed() < KIMI_ME_CACHE_TTL)
            .map(|(_, info)| info.clone())
        {
            return hit;
        }
        let info = match self.http.get(&me_url).bearer_auth(bearer).send().await {
            Ok(resp) if resp.status().is_success() => resp
                .json::<Value>()
                .await
                .ok()
                .map(|val| parse_kimi_me_body(&val))
                .unwrap_or_default(),
            _ => KimiMeInfo::default(),
        };
        if info.user_id.is_some() || info.user_level_name.is_some() {
            let mut guard = self
                .kimi_me_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.len() >= 32 {
                guard.clear();
            }
            guard.insert(cache_key, (Instant::now(), info.clone()));
        }
        info
    }

    #[expect(
        clippy::too_many_lines,
        reason = "Coordinates multi-root OAuth refresh retry, API-key fallback, and canonical alias persistence"
    )]
    pub(super) async fn fetch_kimi(
        &self,
        data_dir: &Path,
        roots: &[PathBuf],
        api_key: &str,
    ) -> Vec<ProviderQuota> {
        if api_key.is_empty() {
            return match kimi_auth::access_tokens(&self.http, roots, false).await {
                Ok(auths) => {
                    let multi_account = auths.len() > 1;
                    let mut out = Vec::with_capacity(auths.len());
                    let mut seen_accounts = std::collections::BTreeSet::new();
                    for auth in auths {
                        let idx = out.len();
                        let label = if idx == 0 {
                            "Kimi Code".to_owned()
                        } else {
                            format!("Kimi Code · 账号 {}", idx + 1)
                        };
                        let mut pending_aliases = Vec::new();
                        let jwt_uid = kimi_auth::extract_jwt_user_id(&auth.bearer);
                        let root_fallback_key =
                            private_account_key("kimi", auth.root.to_string_lossy().as_bytes());
                        let fallback_key = match jwt_uid.as_deref() {
                            Some(uid) => private_account_key("kimi", uid.as_bytes()),
                            None => root_fallback_key.clone(),
                        };
                        pending_aliases.push(root_fallback_key);
                        pending_aliases.push(fallback_key.clone());
                        let (mut first, me) = tokio::join!(
                            self.fetch_kimi_account_at(
                                &auth.usage_url,
                                &auth.bearer,
                                fallback_key,
                                label.clone(),
                                "oauth",
                            ),
                            self.fetch_kimi_me(&auth.usage_url, &auth.bearer),
                        );
                        if let Some(uid) = me.user_id.as_deref() {
                            first.account_key = private_account_key("kimi", uid.as_bytes());
                        }
                        if me.user_level_name.is_some() {
                            first.plan_type.clone_from(&me.user_level_name);
                        }
                        let quota = if !first.available
                            && first.reason.as_deref() == Some("http_401")
                        {
                            match kimi_auth::access_token_in_root(&self.http, &auth.root, true)
                                .await
                            {
                                Ok(refreshed) => {
                                    let (mut retried, retry_me) = tokio::join!(
                                        self.fetch_kimi_account_at(
                                            &refreshed.usage_url,
                                            &refreshed.bearer,
                                            first.account_key,
                                            label,
                                            "oauth",
                                        ),
                                        self.fetch_kimi_me(&refreshed.usage_url, &refreshed.bearer),
                                    );
                                    if let Some(uid) = retry_me.user_id.as_deref() {
                                        retried.account_key =
                                            private_account_key("kimi", uid.as_bytes());
                                    }
                                    if retry_me.user_level_name.is_some() {
                                        retried.plan_type = retry_me.user_level_name;
                                    }
                                    retried
                                }
                                Err(reason) => {
                                    first.reason = Some(reason);
                                    first
                                }
                            }
                        } else {
                            first
                        };
                        if !seen_accounts.insert(quota.account_key.clone()) {
                            continue;
                        }
                        if quota.available {
                            if multi_account {
                                let lane_id = format!("kimi-oauth:{}", quota.account_key);
                                super::write_cached_provider_with_lane(data_dir, &quota, &lane_id);
                            } else {
                                write_cached_provider(data_dir, &quota);
                            }
                            archive_verified_provider(data_dir, &quota);
                            for alias_key in pending_aliases {
                                if alias_key != quota.account_key {
                                    super::store::upsert_alias(
                                        data_dir,
                                        "kimi",
                                        &alias_key,
                                        &quota.account_key,
                                    );
                                }
                            }
                            out.push(quota);
                        } else {
                            let reason = quota.reason.clone();
                            out.push(
                                read_cached_provider(data_dir, &quota.account_key)
                                    .map(|mut cached| {
                                        if let Some(err) = reason {
                                            cached.reason = Some(format!("cached_{err}"));
                                            cached.last_error = Some(err);
                                        }
                                        cached
                                    })
                                    .unwrap_or(quota),
                            );
                        }
                    }
                    out
                }
                Err(reason) => {
                    let key = kimi_auth::peek_jwt_user_id(roots).map_or_else(
                        || "kimi:default".to_owned(),
                        |uid| private_account_key("kimi", uid.as_bytes()),
                    );
                    let quota = unavailable_kimi(key, "Kimi Code".to_owned(), "oauth", &reason);
                    vec![read_cached_provider(data_dir, &quota.account_key).unwrap_or(quota)]
                }
            };
        }

        let label = "Kimi Code".to_owned();
        let fallback_key = private_account_key("kimi", api_key.as_bytes());
        let pending_aliases = vec![fallback_key.clone()];
        let (mut quota, me) = tokio::join!(
            self.fetch_kimi_account_at(KIMI_USAGES_URL, api_key, fallback_key, label, "api-key"),
            self.fetch_kimi_me(KIMI_USAGES_URL, api_key),
        );
        if let Some(uid) = me.user_id.as_deref() {
            quota.account_key = private_account_key("kimi", uid.as_bytes());
        }
        if me.user_level_name.is_some() {
            quota.plan_type = me.user_level_name;
        }
        if quota.available {
            write_cached_provider(data_dir, &quota);
            archive_verified_provider(data_dir, &quota);
            for alias_key in pending_aliases {
                if alias_key != quota.account_key {
                    super::store::upsert_alias(data_dir, "kimi", &alias_key, &quota.account_key);
                }
            }
            vec![quota]
        } else {
            vec![read_cached_provider(data_dir, &quota.account_key).unwrap_or(quota)]
        }
    }

    pub(super) async fn fetch_named_kimi_account(
        &self,
        data_dir: &Path,
        api_key: &str,
        account_key: String,
        label: String,
    ) -> ProviderQuota {
        let (mut quota, me) = tokio::join!(
            self.fetch_kimi_account_at(
                KIMI_USAGES_URL,
                api_key,
                account_key.clone(),
                label,
                "api-key",
            ),
            self.fetch_kimi_me(KIMI_USAGES_URL, api_key),
        );
        if me.user_level_name.is_some() {
            quota.plan_type = me.user_level_name;
        }
        if quota.available {
            write_cached_provider(data_dir, &quota);
            archive_verified_provider(data_dir, &quota);
            quota
        } else {
            read_cached_provider(data_dir, &account_key).unwrap_or(quota)
        }
    }

    async fn fetch_kimi_account_at(
        &self,
        usage_url: &str,
        bearer: &str,
        account_key: String,
        label: String,
        source: &str,
    ) -> ProviderQuota {
        let body = match fetch_quota_json(self.http.get(usage_url).bearer_auth(bearer)).await {
            Ok(body) => body,
            Err(reason) => return unavailable_kimi(account_key, label, source, &reason),
        };
        let mut quota = unavailable_kimi(account_key, label, source, "empty");
        quota.windows = parse_kimi_usage_body(&body);
        quota.available = !quota.windows.is_empty();
        if quota.available {
            quota.reason = None;
        }
        quota.fetched_at = Some(Utc::now().to_rfc3339());
        quota
    }
}

pub(super) fn private_account_key(provider: &str, identifier: &[u8]) -> String {
    let digest = hex::encode(Sha256::digest(identifier));
    format!("{provider}:default:{digest:.16}")
}

fn request_reason(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "timeout".into()
    } else if let Some(status) = error.status() {
        format!("http_{}", status.as_u16())
    } else {
        "fetch_failed".into()
    }
}

fn scan_codex_rollout_roots(roots: &[PathBuf]) -> Result<Vec<ProviderQuota>, &'static str> {
    let mut found = Vec::new();
    let mut last_err = "rollout_not_found";
    for root in roots {
        let key = read_codex_auth(root).map_or_else(
            || "openai:default".to_owned(),
            |auth| codex_account_key(Some(&auth)),
        );
        match scan_codex_rollout_quota(std::slice::from_ref(root), &key) {
            Ok(quota) => found.push(quota),
            Err(err) => last_err = err,
        }
    }
    if found.is_empty() {
        Err(last_err)
    } else {
        Ok(found)
    }
}

pub(super) async fn fetch_quota_json(request: reqwest::RequestBuilder) -> Result<Value, String> {
    fetch_quota_json_with_retry_after(request)
        .await
        .map_err(|(reason, _)| reason)
}

pub(super) async fn fetch_quota_json_with_retry_after(
    request: reqwest::RequestBuilder,
) -> Result<Value, (String, Option<Duration>)> {
    let response = request
        .send()
        .await
        .map_err(|e| (request_reason(&e), None))?;
    if !response.status().is_success() {
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(Duration::from_secs);
        return Err((format!("http_{}", response.status().as_u16()), retry_after));
    }
    response
        .json()
        .await
        .map_err(|e| (request_reason(&e), None))
}

pub(super) fn unavailable_kimi(
    account_key: String,
    label: String,
    source: &str,
    reason: &str,
) -> ProviderQuota {
    ProviderQuota {
        provider: "kimi".to_owned(),
        tool: "kimi-code".to_owned(),
        label,
        available: false,
        reason: Some(reason.to_owned()),
        source: Some(source.to_owned()),
        plan_type: None,
        credits_balance: None,
        reset_credits: None,
        account_key,
        fetched_at: None,
        windows: Vec::new(),
        device: default_local_device(),
        device_label: default_local_device_label(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    }
}

pub(super) struct CodexAuth {
    pub(super) access_token: String,
    pub(super) account_id: Option<String>,
}

fn read_codex_auth(home: &Path) -> Option<CodexAuth> {
    let text = fs::read_to_string(home.join("auth.json")).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    let tokens = val.get("tokens")?;
    let access_token = tokens.get("access_token")?.as_str()?.trim().to_owned();
    if access_token.is_empty() {
        return None;
    }
    let account_id = tokens
        .get("account_id")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    Some(CodexAuth {
        access_token,
        account_id,
    })
}

fn codex_account_key(auth: Option<&CodexAuth>) -> String {
    let Some(account_id) = auth.and_then(|a| a.account_id.as_deref()) else {
        return "openai:default".to_owned();
    };
    let hex_str = hex::encode(Sha256::digest(account_id.as_bytes()));
    format!("openai:{hex_str:.16}")
}

pub(super) fn normalize_codex_plan(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 40 {
        return None;
    }
    let normalized = match trimmed.to_ascii_lowercase().as_str() {
        "free" => "Free".to_owned(),
        "go" => "Go".to_owned(),
        "plus" => "Plus".to_owned(),
        "prolite" | "pro_lite" | "pro-lite" | "pro_5x" | "pro-5x" | "pro100" | "pro_100" => {
            "Pro 5x".to_owned()
        }
        "pro" | "pro_20x" | "pro-20x" | "pro200" | "pro_200" => "Pro 20x".to_owned(),
        "team" => "Team".to_owned(),
        "edu" => "Edu".to_owned(),
        "enterprise" => "Enterprise".to_owned(),
        _ => {
            let mut chars = trimmed.chars();
            let first = chars.next()?;
            format!("{}{}", first.to_uppercase(), chars.as_str())
        }
    };
    Some(normalized)
}

pub(super) fn extract_codex_plan_from_id_token(id_token: &str) -> Option<String> {
    let payload_b64 = id_token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    claims
        .get("https://api.openai.com/auth")
        .and_then(|auth| auth.get("chatgpt_plan_type"))
        .and_then(Value::as_str)
        .and_then(normalize_codex_plan)
}

fn extract_codex_auth_plan(roots: &[PathBuf]) -> Option<String> {
    for root in roots {
        let Ok(text) = fs::read_to_string(root.join("auth.json")) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(plan) = val
            .pointer("/tokens/id_token")
            .and_then(Value::as_str)
            .and_then(extract_codex_plan_from_id_token)
        {
            return Some(plan);
        }
    }
    None
}

pub(super) fn kimi_me_url(usage_url: &str) -> String {
    let base = usage_url.trim_end_matches('/');
    if let Some(prefix) = base.strip_suffix("/usages") {
        format!("{prefix}/me")
    } else {
        format!("{base}/me")
    }
}

pub(super) fn parse_kimi_me_body(body: &Value) -> KimiMeInfo {
    let data = body.get("data").filter(|v| v.is_object()).unwrap_or(body);
    let user_id = ["user_id", "userId", "id"]
        .iter()
        .find_map(|key| data.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_owned);
    let user_level_name = data
        .get("user_level_name")
        .or_else(|| data.get("userLevelName"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 40)
        .map(str::to_owned);
    KimiMeInfo {
        user_id,
        user_level_name,
    }
}

pub(super) fn parse_epoch_iso(val: Option<&Value>) -> Option<String> {
    let val = val?;
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                return Some(dt.with_timezone(&Utc).to_rfc3339());
            }
        }
    }
    let raw = val.as_f64().or_else(|| val.as_str()?.trim().parse().ok())?;
    if !raw.is_finite() || raw <= 0.0 {
        return None;
    }
    #[allow(clippy::cast_possible_truncation)]
    let ms = if raw < 20_000_000_000.0 {
        (raw * 1000.0) as i64
    } else {
        raw as i64
    };
    DateTime::from_timestamp_millis(ms).map(|dt| dt.to_rfc3339())
}

fn parse_codex_window(obj: Option<&Value>, kind: &str, label: &str) -> Option<QuotaWindow> {
    let obj = obj?.as_object()?;
    let used = obj
        .get("used_percent")
        .or_else(|| obj.get("usedPercent"))
        .and_then(Value::as_f64)?;
    if !used.is_finite() {
        return None;
    }
    let resets_at = parse_epoch_iso(
        obj.get("resets_at")
            .or_else(|| obj.get("reset_at"))
            .or_else(|| obj.get("resetsAt")),
    );
    Some(QuotaWindow {
        kind: kind.to_owned(),
        label: label.to_owned(),
        used_percent: used.clamp(0.0, 100.0),
        resets_at,
        amounts: None,
    })
}

impl ResetCredits {
    pub(crate) fn valid_for_sync(&self) -> bool {
        let valid_time = |s: &str| s.len() <= 40 && DateTime::parse_from_rfc3339(s).is_ok();
        self.available_count <= 10_000
            && valid_time(&self.observed_at)
            && self.next_expiry_at.as_deref().is_none_or(valid_time)
            && self
                .expiring_within_7d
                .is_none_or(|n| n <= self.available_count)
            && self.expires.as_ref().is_none_or(|groups| {
                groups.len() <= 64
                    && groups.iter().all(|g| {
                        g.count > 0
                            && g.count <= self.available_count
                            && g.expires_at.as_deref().is_none_or(valid_time)
                    })
                    && groups.iter().map(|g| g.count).sum::<u32>() == self.available_count
            })
    }

    fn from_usage(body: &Value, now: DateTime<Utc>) -> Option<Self> {
        let count = body
            .get("rate_limit_reset_credits")?
            .get("available_count")?;
        let available_count = if let Some(n) = count.as_u64() {
            u32::try_from(n).ok()?
        } else {
            let n = count.as_f64()?;
            if !(0.0..=f64::from(u32::MAX)).contains(&n) || n.fract() != 0.0 {
                return None;
            }
            #[expect(
                clippy::cast_possible_truncation,
                clippy::cast_sign_loss,
                reason = "checked integral u32 range above"
            )]
            let count = n as u32;
            count
        };
        let empty = available_count == 0;
        Some(Self {
            available_count,
            observed_at: now.to_rfc3339(),
            detail_state: if empty {
                ResetCreditDetailState::Available
            } else {
                ResetCreditDetailState::NotRequested
            },
            next_expiry_at: None,
            expiring_within_7d: empty.then_some(0),
            expires: empty.then(Vec::new),
        })
    }

    fn expiring_soon(&self, now: DateTime<Utc>) -> u32 {
        let cutoff = now + Days::new(7);
        self.expires
            .iter()
            .flatten()
            .filter(|group| {
                group
                    .expires_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .is_some_and(|at| at >= now && at <= cutoff)
            })
            .map(|group| group.count)
            .sum()
    }

    fn apply_detail(&mut self, body: &Value, now: DateTime<Utc>) -> Option<ResetCreditDetailState> {
        let mut groups = BTreeMap::new();
        let mut permanent = 0;
        let mut seen = 0_u32;
        for credit in body.get("credits")?.as_array()? {
            if credit.get("status").and_then(Value::as_str) != Some("available")
                || credit
                    .get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| id.trim().is_empty())
            {
                continue;
            }
            seen = seen.checked_add(1)?;
            match credit.get("expires_at") {
                None | Some(Value::Null) => permanent += 1,
                Some(value) => {
                    let iso = parse_epoch_iso(Some(value))?;
                    let at = DateTime::parse_from_rfc3339(&iso).ok()?.to_utc();
                    *groups.entry(at).or_insert(0) += 1;
                }
            }
        }
        if seen != self.available_count {
            return Some(ResetCreditDetailState::Partial);
        }
        let mut expires: Vec<_> = groups
            .into_iter()
            .map(|(at, count)| ResetCreditExpiry {
                count,
                expires_at: Some(at.to_rfc3339()),
            })
            .collect();
        self.next_expiry_at = expires.first().and_then(|g| g.expires_at.clone());
        if permanent > 0 {
            expires.push(ResetCreditExpiry {
                count: permanent,
                expires_at: None,
            });
        }
        self.expires = Some(expires);
        self.expiring_within_7d = Some(self.expiring_soon(now));
        Some(ResetCreditDetailState::Available)
    }
}

pub(super) fn parse_codex_wham_at(
    body: &Value,
    account_key: &str,
    now: DateTime<Utc>,
) -> Option<ProviderQuota> {
    let rl = body.get("rate_limit")?;
    let mut windows = Vec::new();
    if let Some(w) = parse_codex_window(rl.get("primary_window"), "session", "5-hour") {
        windows.push(w);
    }
    if let Some(w) = parse_codex_window(rl.get("secondary_window"), "weekly", "Weekly") {
        windows.push(w);
    }
    if windows.is_empty() {
        return None;
    }
    let credits_balance = body.get("credits").and_then(|c| pick_f64(c, &["balance"]));
    let plan_type = body
        .get("plan_type")
        .and_then(Value::as_str)
        .and_then(normalize_codex_plan);
    Some(ProviderQuota {
        provider: "openai".to_owned(),
        tool: "codex".to_owned(),
        label: "Codex (OpenAI)".to_owned(),
        available: true,
        reason: None,
        source: Some("wham".to_owned()),
        plan_type,
        credits_balance,
        reset_credits: ResetCredits::from_usage(body, now),
        account_key: account_key.to_owned(),
        fetched_at: Some(now.to_rfc3339()),
        windows,
        device: default_local_device(),
        device_label: default_local_device_label(),
        balances: None,
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    })
}

fn scan_codex_rollout_quota(
    roots: &[PathBuf],
    account_key: &str,
) -> Result<ProviderQuota, &'static str> {
    let auth_plan = extract_codex_auth_plan(roots);
    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for root in roots {
        let sessions = root.join("sessions");
        collect_jsonl_files(&sessions, 0, &mut candidates);
    }
    if candidates.is_empty() {
        return Err("no_rollout");
    }
    candidates.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));

    for (_, path) in candidates.into_iter().take(10) {
        if let Some((windows, fetched_at, rollout_plan)) = extract_latest_codex_rate_limits(&path) {
            return Ok(ProviderQuota {
                provider: "openai".to_owned(),
                tool: "codex".to_owned(),
                label: "Codex (OpenAI)".to_owned(),
                available: true,
                reason: None,
                source: Some("rollout".to_owned()),
                plan_type: rollout_plan.or(auth_plan),
                credits_balance: None,
                reset_credits: None,
                account_key: account_key.to_owned(),
                fetched_at: Some(fetched_at),
                windows,
                device: default_local_device(),
                device_label: default_local_device_label(),
                balances: None,
                account_state: None,
                transport_source: None,
                freshness: None,
                last_error: None,
            });
        }
    }
    Err("rollout_empty")
}

fn collect_jsonl_files(dir: &Path, depth: u8, out: &mut Vec<(std::time::SystemTime, PathBuf)>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_jsonl_files(&path, depth + 1, out);
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
        {
            if let Ok(mtime) = meta.modified() {
                out.push((mtime, path));
            }
        }
    }
}

fn extract_latest_codex_rate_limits(
    path: &Path,
) -> Option<(Vec<QuotaWindow>, String, Option<String>)> {
    const TAIL_BYTES: u64 = 256 * 1024;
    let mut file = File::open(path).ok()?;
    let start = file.metadata().ok()?.len().saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut buf).ok()?;

    for line in buf.split(|&byte| byte == b'\n').rev() {
        let Ok(line) = std::str::from_utf8(line) else {
            continue;
        };
        let trimmed = line.trim();
        if !trimmed.contains("rate_limits") {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let payload = val.get("payload").unwrap_or(&val);
        let Some(rl) = payload.get("rate_limits") else {
            continue;
        };
        let mut windows = Vec::new();
        if let Some(w) = parse_codex_window(rl.get("primary"), "session", "5-hour") {
            windows.push(w);
        }
        if let Some(w) = parse_codex_window(rl.get("secondary"), "weekly", "Weekly") {
            windows.push(w);
        }
        if let Some(ts) = parse_epoch_iso(val.get("timestamp")).filter(|_| !windows.is_empty()) {
            let plan = rl
                .get("plan_type")
                .and_then(Value::as_str)
                .and_then(normalize_codex_plan);
            return Some((windows, ts, plan));
        }
    }
    None
}

pub(super) fn quota_path_matches(provider: &str, tool: &str) -> bool {
    registry::provider_matches_tool(provider, tool)
}

pub(super) fn pick_f64(obj: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(v) = obj.get(*key) {
            if let Some(n) = v.as_f64() {
                if n.is_finite() {
                    return Some(n);
                }
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.trim().replace([',', '$'], "").parse::<f64>() {
                    if n.is_finite() {
                        return Some(n);
                    }
                }
            }
        }
    }
    None
}

fn kimi_used_percent(detail: &Value) -> Option<f64> {
    let used = pick_f64(
        detail,
        &[
            "used",
            "usedValue",
            "used_value",
            "usedAmount",
            "used_amount",
            "currentValue",
            "current_value",
        ],
    );
    let limit = pick_f64(
        detail,
        &[
            "limit",
            "limitValue",
            "limit_value",
            "total",
            "totalValue",
            "total_value",
            "quota",
            "max",
        ],
    );
    if let Some(lim) = limit {
        if lim > 0.0 {
            if let Some(u) = used {
                return Some((u / lim * 100.0).clamp(0.0, 100.0));
            }
            if let Some(rem) = pick_f64(detail, &["remaining", "remainingValue", "remaining_value"])
            {
                return Some(((lim - rem) / lim * 100.0).clamp(0.0, 100.0));
            }
        }
    }
    pick_f64(
        detail,
        &[
            "percent",
            "percentage",
            "usedPercent",
            "used_percent",
            "usagePercentage",
        ],
    )
    .map(|p| p.clamp(0.0, 100.0))
}

fn kimi_ratio_window(
    obj: &Value,
    kind: &str,
    label: &str,
    reset_keys: &[&str],
) -> Option<QuotaWindow> {
    let pct = pick_f64(obj, &["used_ratio", "usedRatio"])
        .map(|ratio| (ratio * 100.0).clamp(0.0, 100.0))
        .or_else(|| kimi_used_percent(obj))?;
    let resets_at = reset_keys.iter().find_map(|k| parse_epoch_iso(obj.get(*k)));
    Some(QuotaWindow {
        kind: kind.to_owned(),
        label: label.to_owned(),
        used_percent: pct,
        resets_at,
        amounts: None,
    })
}

fn parse_kimi_modern_usages(data: &Value, reset_keys: &[&str]) -> (Vec<QuotaWindow>, bool) {
    let mut windows = Vec::new();
    let mut has_modern_monthly = false;
    let Some(usages) = data.get("usages").and_then(Value::as_object) else {
        return (windows, has_modern_monthly);
    };
    if let Some(w5h) = usages
        .get("limit_5h")
        .filter(|v| v.is_object())
        .and_then(|v| kimi_ratio_window(v, "session", "5-hour", reset_keys))
    {
        windows.push(w5h);
    }
    if let Some(w_month) = usages
        .get("limit_month_total")
        .filter(|v| v.is_object())
        .and_then(|v| kimi_ratio_window(v, "monthly", "Monthly", reset_keys))
    {
        has_modern_monthly = true;
        windows.push(w_month);
    }
    if let Some(w_code) = usages
        .get("limit_month_code")
        .filter(|v| v.is_object())
        .and_then(|v| kimi_ratio_window(v, "bucket:month-code", "Monthly code", reset_keys))
    {
        windows.push(w_code);
    }
    (windows, has_modern_monthly)
}

fn parse_kimi_limit_entry(entry: &Value, reset_keys: &[&str]) -> Option<QuotaWindow> {
    let detail = ["detail", "usage", "quota"]
        .iter()
        .find_map(|k| entry.get(*k).filter(|v| v.is_object()))
        .unwrap_or(entry);
    let pct = kimi_used_percent(detail)?;
    let win = ["window", "period", "rateLimit", "rate_limit"]
        .iter()
        .find_map(|k| entry.get(*k).filter(|v| v.is_object()))
        .unwrap_or(entry);
    let dur = pick_f64(
        win,
        &[
            "duration",
            "windowDuration",
            "window_duration",
            "size",
            "value",
        ],
    );
    let unit = ["timeUnit", "time_unit", "unit", "windowUnit"]
        .iter()
        .find_map(|k| win.get(*k).and_then(Value::as_str))
        .unwrap_or_default()
        .to_ascii_uppercase();
    let minutes = dur.and_then(|d| {
        if unit.contains("MIN") {
            Some(d)
        } else if unit.contains("HOUR") {
            Some(d * 60.0)
        } else if unit.contains("DAY") {
            Some(d * 1440.0)
        } else if unit.contains("WEEK") {
            Some(d * 10_080.0)
        } else if unit.contains("MONTH") {
            Some(d * 43_200.0)
        } else {
            None
        }
    });
    let (kind, label) = if minutes.is_some_and(|m| m <= 360.0) {
        ("session", "5-hour")
    } else if minutes.is_some_and(|m| m >= 28.0 * 1440.0) {
        ("monthly", "Monthly")
    } else {
        ("weekly", "Weekly")
    };
    let resets_at = reset_keys
        .iter()
        .find_map(|k| parse_epoch_iso(detail.get(*k).or_else(|| win.get(*k))));
    Some(QuotaWindow {
        kind: kind.to_owned(),
        label: label.to_owned(),
        used_percent: pct,
        resets_at,
        amounts: None,
    })
}

pub(super) fn parse_kimi_usage_body(body: &Value) -> Vec<QuotaWindow> {
    let data = body.get("data").filter(|v| v.is_object()).unwrap_or(body);
    let reset_keys = ["reset_at", "resetAt", "resetTime", "reset_time"];

    // Prefer the modern `usages` object (`limit_5h` / `limit_month_total` / `limit_month_code`)
    // when present so legacy uncapped `usage` (`remaining = 100` after weekly cap removal) never
    // masks real monthly consumption.
    let (mut windows, has_modern_monthly) = parse_kimi_modern_usages(data, &reset_keys);

    if !has_modern_monthly {
        if let Some(usage) = data.get("usage").filter(|v| v.is_object()) {
            if let Some(pct) = kimi_used_percent(usage) {
                let resets_at = reset_keys
                    .iter()
                    .find_map(|k| parse_epoch_iso(usage.get(*k)));
                windows.push(QuotaWindow {
                    kind: "weekly".to_owned(),
                    label: usage
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Weekly")
                        .to_owned(),
                    used_percent: pct,
                    resets_at,
                    amounts: None,
                });
            }
        }
    }

    let limits = [
        "limits",
        "limitInfos",
        "limit_infos",
        "rateLimits",
        "rate_limits",
    ]
    .iter()
    .find_map(|k| data.get(*k).and_then(Value::as_array));
    if let Some(entries) = limits {
        windows.extend(
            entries
                .iter()
                .filter_map(|entry| parse_kimi_limit_entry(entry, &reset_keys)),
        );
    }

    // Deduplicate by window kind, preferring earlier modern entries unless they lack resets_at.
    let mut by_kind: BTreeMap<String, QuotaWindow> = BTreeMap::new();
    for w in windows {
        let replace = by_kind
            .get(&w.kind)
            .is_none_or(|prev| prev.resets_at.is_none() && w.resets_at.is_some());
        if replace {
            by_kind.insert(w.kind.clone(), w);
        }
    }
    by_kind.into_values().collect()
}
