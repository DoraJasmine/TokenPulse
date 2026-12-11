//! Quota monitoring, 60-second background sampler, and equivalent capacity API.

mod antigravity;
pub mod estimator;
mod kimi_auth;

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use dm_core::Tool;
use dm_store::{Filter, RecordPage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use self::estimator::{CapacitySnapshot, QuotaSample, UsageEntry, estimate_capacity};
use crate::app_settings::AppSettings;
use crate::routes::AppState;
use crate::usage::UsageState;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(60);
const FETCH_CACHE_TTL: Duration = Duration::from_secs(60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(8);
const RETENTION_MS: i64 = 90 * 86_400_000;
const CODEX_WHAM_URL: &str = "https://chatgpt.com/backend-api/wham/usage";
const KIMI_USAGES_URL: &str = "https://api.kimi.com/coding/v1/usages";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub kind: String,
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuota {
    pub provider: String,
    pub tool: String,
    pub label: String,
    pub available: bool,
    pub reason: Option<String>,
    pub source: Option<String>,
    pub plan_type: Option<String>,
    pub credits_balance: Option<f64>,
    pub account_key: String,
    pub fetched_at: Option<String>,
    pub windows: Vec<QuotaWindow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationSession {
    pub id: String,
    pub provider: String,
    pub window: String,
    pub started_at: String,
    pub start_used_percent: f64,
    pub start_resets_at: Option<String>,
    pub account_key: String,
}

#[derive(Default)]
struct CachedSnapshot {
    fetched_at: Option<Instant>,
    providers: Vec<ProviderQuota>,
}

pub struct QuotaService {
    usage: UsageState,
    http: reqwest::Client,
    cache: AsyncMutex<CachedSnapshot>,
    storage: Mutex<()>,
}

impl QuotaService {
    #[must_use]
    pub fn new(usage: UsageState) -> Arc<Self> {
        let http = reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("doramonitor")
            .build()
            .expect("quota HTTP client configuration is valid");
        Arc::new(Self {
            usage,
            http,
            cache: AsyncMutex::new(CachedSnapshot::default()),
            storage: Mutex::new(()),
        })
    }

    pub async fn run_sampler(self: Arc<Self>, shutdown: CancellationToken) {
        let mut ticker = interval(SAMPLE_INTERVAL);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        ticker.tick().await;
        tokio::select! {
            () = shutdown.cancelled() => return,
            () = tokio::time::sleep(Duration::from_secs(5)) => {}
        }
        loop {
            let _ = self.sample_once(false).await;
            tokio::select! {
                () = shutdown.cancelled() => break,
                _ = ticker.tick() => {}
            }
        }
    }

    pub async fn current_providers(&self, force: bool) -> Vec<ProviderQuota> {
        let mut cache = self.cache.lock().await;
        if !force
            && cache
                .fetched_at
                .is_some_and(|t| t.elapsed() < FETCH_CACHE_TTL)
        {
            return cache.providers.clone();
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
                        self.fetch_kimi_account(
                            &account.api_key,
                            format!("kimi:{key}"),
                            format!("Kimi Code · {}", account.label),
                            "api-key",
                        )
                    })
            ),
            antigravity::fetch(antigravity_roots),
        );
        let mut providers = vec![codex, kimi, antigravity];
        providers.extend(extra_kimi);
        cache.fetched_at = Some(Instant::now());
        cache.providers.clone_from(&providers);
        providers
    }

    async fn sample_once(self: &Arc<Self>, force: bool) -> Vec<ProviderQuota> {
        let providers = self.current_providers(force).await;
        if self.usage.is_legacy() {
            return providers;
        }
        let data_dir = self.usage.snapshot().data_dir;
        let svc = Arc::clone(self);
        let to_store = providers.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _guard = svc
                .storage
                .lock()
                .map_err(|_| anyhow::anyhow!("quota storage unavailable"))?;
            record_auto_samples(&data_dir, &to_store)
        })
        .await;
        providers
    }

    async fn fetch_codex(
        &self,
        data_dir: &Path,
        roots: &[PathBuf],
        use_oauth: bool,
    ) -> ProviderQuota {
        let roots_owned = roots.to_vec();
        let account_key = tokio::task::spawn_blocking(move || codex_account_key(&roots_owned))
            .await
            .unwrap_or_else(|_| "openai:default".to_owned());

        if use_oauth {
            if let Some(wham) = self.fetch_codex_wham(data_dir, roots, &account_key).await {
                return wham;
            }
        }

        let roots_owned = roots.to_vec();
        let account_clone = account_key.clone();
        let rollout = tokio::task::spawn_blocking(move || {
            scan_codex_rollout_quota(&roots_owned, &account_clone)
        })
        .await
        .ok()
        .flatten();
        if let Some(q) = rollout {
            return q;
        }

        if let Some(cached) = read_cached_provider(&data_dir.join("codex-quota.json"), &account_key)
        {
            return cached;
        }

        ProviderQuota {
            provider: "openai".to_owned(),
            tool: "codex".to_owned(),
            label: "Codex (OpenAI)".to_owned(),
            available: false,
            reason: Some("no_codex_rate_limits".to_owned()),
            source: None,
            plan_type: None,
            credits_balance: None,
            account_key,
            fetched_at: None,
            windows: Vec::new(),
        }
    }

    async fn fetch_codex_wham(
        &self,
        data_dir: &Path,
        roots: &[PathBuf],
        account_key: &str,
    ) -> Option<ProviderQuota> {
        let auth = roots.iter().find_map(|r| read_codex_auth(r))?;
        let mut req = self
            .http
            .get(CODEX_WHAM_URL)
            .bearer_auth(&auth.access_token);
        if let Some(ref acct) = auth.account_id {
            req = req.header("ChatGPT-Account-Id", acct);
        }
        let resp = req.send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: Value = resp.json().await.ok()?;
        let quota = parse_codex_wham(&body, account_key)?;
        write_cached_provider(&data_dir.join("codex-quota.json"), &quota);
        Some(quota)
    }

    async fn fetch_kimi(&self, data_dir: &Path, roots: &[PathBuf], api_key: &str) -> ProviderQuota {
        let cache = data_dir.join("kimi-quota.json");
        let label = "Kimi Code".to_owned();
        let quota = if api_key.is_empty() {
            match kimi_auth::access_token(&self.http, roots).await {
                Ok((bearer, root)) => {
                    let key = private_account_key("kimi", root.to_string_lossy().as_bytes());
                    self.fetch_kimi_account(&bearer, key, label, "oauth").await
                }
                Err(reason) => unavailable_kimi("kimi:default".to_owned(), label, "oauth", reason),
            }
        } else {
            let key = private_account_key("kimi", api_key.as_bytes());
            self.fetch_kimi_account(api_key, key, label, "api-key")
                .await
        };
        if quota.available {
            write_cached_provider(&cache, &quota);
            quota
        } else {
            read_cached_provider(&cache, &quota.account_key).unwrap_or(quota)
        }
    }

    async fn fetch_kimi_account(
        &self,
        bearer: &str,
        account_key: String,
        label: String,
        source: &str,
    ) -> ProviderQuota {
        let mut quota = unavailable_kimi(account_key, label, source, "fetch_failed");
        if let Ok(response) = self
            .http
            .get(KIMI_USAGES_URL)
            .bearer_auth(bearer)
            .send()
            .await
        {
            if !response.status().is_success() {
                quota.reason = Some(format!("http_{}", response.status().as_u16()));
            } else if let Ok(body) = response.json::<Value>().await {
                quota.windows = parse_kimi_usage_body(&body);
                quota.available = !quota.windows.is_empty();
                quota.reason = (!quota.available).then(|| "empty".to_owned());
                quota.fetched_at = Some(Utc::now().to_rfc3339());
            }
        }
        quota
    }

    fn compute_capacities(
        &self,
        providers: &[ProviderQuota],
    ) -> BTreeMap<String, CapacitySnapshot> {
        let eligible = |p: &&ProviderQuota| {
            matches!(p.provider.as_str(), "openai" | "kimi") && !is_named_kimi(p)
        };
        let mut calibratable = providers.iter().filter(eligible).peekable();
        if calibratable.peek().is_none() {
            return BTreeMap::new();
        }
        let snap = self.usage.snapshot();
        let samples = load_samples(&snap.data_dir);
        let pricing = self.usage.query().current_pricing().unwrap_or_default();
        let now_ms = Utc::now().timestamp_millis();

        let (min_ms, max_ms) = samples
            .iter()
            .filter(|sample| {
                providers.iter().filter(eligible).any(|provider| {
                    provider.account_key == sample.account_key
                        && provider.provider == sample.provider
                })
            })
            .map(|sample| sample_time(&sample.sampled_at))
            .fold((i64::MAX, i64::MIN), |(lo, hi), t| (lo.min(t), hi.max(t)));

        let records = if min_ms < max_ms {
            self.load_usage_entries(min_ms, max_ms.saturating_add(1), &pricing)
        } else {
            Vec::new()
        };

        let mut out = BTreeMap::new();
        for p in calibratable {
            let cap = estimate_capacity(
                &p.provider,
                &samples,
                &records,
                Some(&p.account_key),
                now_ms,
                &pricing,
            );
            out.insert(p.account_key.clone(), cap);
        }
        out
    }

    #[allow(clippy::cast_precision_loss)]
    fn load_usage_entries(
        &self,
        from: i64,
        to: i64,
        pricing: &dm_core::PriceSettings,
    ) -> Vec<UsageEntry> {
        let filter = Filter {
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
            records.extend(page.rows.into_iter().map(|row| UsageEntry {
                time: row.record.time,
                tool: row.record.tool,
                model_resolved: row.record.model_resolved,
                input_other: row.record.tokens.input_other as f64,
                input_cache_read: row.record.tokens.input_cache_read as f64,
                input_cache_creation: row.record.tokens.input_cache_creation as f64,
                output: row.record.tokens.output as f64,
                cost_cny: row.quote.cost_cny,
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

fn private_account_key(provider: &str, identifier: &[u8]) -> String {
    let digest = hex::encode(Sha256::digest(identifier));
    format!("{provider}:default:{}", &digest[..16])
}

fn is_named_kimi(quota: &ProviderQuota) -> bool {
    quota.provider == "kimi" && !quota.account_key.starts_with("kimi:default:")
}

fn unavailable_kimi(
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
        account_key,
        fetched_at: None,
        windows: Vec::new(),
    }
}

struct CodexAuth {
    access_token: String,
    account_id: Option<String>,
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

fn codex_account_key(roots: &[PathBuf]) -> String {
    for root in roots {
        if let Some(auth) = read_codex_auth(root) {
            if let Some(acct) = auth.account_id {
                let digest = Sha256::digest(acct.as_bytes());
                let hex_str = hex::encode(digest);
                return format!("openai:{}", &hex_str[..16]);
            }
        }
    }
    "openai:default".to_owned()
}

fn parse_epoch_iso(val: Option<&Value>) -> Option<String> {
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
    })
}

fn parse_codex_wham(body: &Value, account_key: &str) -> Option<ProviderQuota> {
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
    let credits_balance = body
        .get("credits")
        .and_then(|c| c.get("balance"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite());
    let plan_type = body
        .get("plan_type")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some(ProviderQuota {
        provider: "openai".to_owned(),
        tool: "codex".to_owned(),
        label: "Codex (OpenAI)".to_owned(),
        available: true,
        reason: None,
        source: Some("wham".to_owned()),
        plan_type,
        credits_balance,
        account_key: account_key.to_owned(),
        fetched_at: Some(Utc::now().to_rfc3339()),
        windows,
    })
}

fn scan_codex_rollout_quota(roots: &[PathBuf], account_key: &str) -> Option<ProviderQuota> {
    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for root in roots {
        let sessions = root.join("sessions");
        collect_jsonl_files(&sessions, 0, &mut candidates);
    }
    candidates.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));

    for (_, path) in candidates.into_iter().take(10) {
        if let Some((windows, fetched_at)) = extract_latest_codex_rate_limits(&path) {
            return Some(ProviderQuota {
                provider: "openai".to_owned(),
                tool: "codex".to_owned(),
                label: "Codex (OpenAI)".to_owned(),
                available: true,
                reason: None,
                source: Some("rollout".to_owned()),
                plan_type: None,
                credits_balance: None,
                account_key: account_key.to_owned(),
                fetched_at: Some(fetched_at),
                windows,
            });
        }
    }
    None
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

fn extract_latest_codex_rate_limits(path: &Path) -> Option<(Vec<QuotaWindow>, String)> {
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
            return Some((windows, ts));
        }
    }
    None
}

fn quota_path_matches(provider: &str, tool: &str) -> bool {
    match tool {
        "" | "all" => true,
        "codex" => provider == "openai",
        "kimi-code" => provider == "kimi",
        _ => provider == tool,
    }
}

fn pick_f64(obj: &Value, keys: &[&str]) -> Option<f64> {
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

fn parse_kimi_usage_body(body: &Value) -> Vec<QuotaWindow> {
    let data = body.get("data").filter(|v| v.is_object()).unwrap_or(body);
    let mut windows = Vec::new();
    let reset_keys = ["reset_at", "resetAt", "resetTime", "reset_time"];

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
            });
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
        for entry in entries {
            let detail = ["detail", "usage", "quota"]
                .iter()
                .find_map(|k| entry.get(*k).filter(|v| v.is_object()))
                .unwrap_or(entry);
            let Some(pct) = kimi_used_percent(detail) else {
                continue;
            };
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
                } else {
                    None
                }
            });
            let is_session = minutes.is_some_and(|m| m <= 360.0);
            let resets_at = reset_keys
                .iter()
                .find_map(|k| parse_epoch_iso(detail.get(*k).or_else(|| win.get(*k))));
            windows.push(QuotaWindow {
                kind: if is_session { "session" } else { "weekly" }.to_owned(),
                label: if is_session { "5-hour" } else { "Weekly" }.to_owned(),
                used_percent: pct,
                resets_at,
            });
        }
    }

    // Deduplicate by window kind, preferring entries with resets_at.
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

fn estimator_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("quota-estimator")
}

fn read_cached_provider(path: &Path, account_key: &str) -> Option<ProviderQuota> {
    let mut quota: ProviderQuota = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    if quota.account_key != account_key || !quota.available || quota.windows.is_empty() {
        return None;
    }
    quota.reason = Some("stale".to_owned());
    Some(quota)
}

fn write_cached_provider(path: &Path, quota: &ProviderQuota) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(body) = serde_json::to_string_pretty(quota) {
        if fs::write(&tmp, body).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

fn load_samples(data_dir: &Path) -> Vec<QuotaSample> {
    retained_samples(data_dir).0
}

fn retained_samples(data_dir: &Path) -> (Vec<QuotaSample>, bool) {
    let path = estimator_dir(data_dir).join("samples.jsonl");
    let Ok(file) = File::open(path) else {
        return (Vec::new(), false);
    };
    let cutoff = Utc::now().timestamp_millis() - RETENTION_MS;
    let mut out = Vec::new();
    let mut expired = false;
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(sample) = serde_json::from_str::<QuotaSample>(trimmed) {
            if sample_time(&sample.sampled_at) >= cutoff {
                out.push(sample);
            } else {
                expired = true;
            }
        }
    }
    (out, expired)
}

fn append_sample(data_dir: &Path, sample: &QuotaSample) -> Result<()> {
    let dir = estimator_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join("samples.jsonl");
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{}", serde_json::to_string(sample)?)?;
    Ok(())
}

fn record_auto_samples(data_dir: &Path, providers: &[ProviderQuota]) -> Result<()> {
    let (existing, expired) = retained_samples(data_dir);
    if expired {
        let path = estimator_dir(data_dir).join("samples.jsonl");
        let tmp = path.with_extension("jsonl.tmp");
        let mut writer = std::io::BufWriter::new(File::create(&tmp)?);
        for sample in &existing {
            writeln!(writer, "{}", serde_json::to_string(sample)?)?;
        }
        writer.flush()?;
        drop(writer);
        fs::rename(tmp, path)?;
    }
    let history = load_history(data_dir);

    for p in providers {
        if !p.available || p.reason.is_some() {
            continue;
        }
        let Some(observed_at) = p.fetched_at.as_ref() else {
            continue;
        };
        let observed_ms = sample_time(observed_at);
        if observed_ms < Utc::now().timestamp_millis() - RETENTION_MS {
            continue;
        }
        for w in &p.windows {
            let last = existing.iter().rev().find(|s| {
                s.provider == p.provider && s.account_key == p.account_key && s.window == w.kind
            });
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
                    account_key: p.account_key.clone(),
                    source: "auto".to_owned(),
                };
                append_sample(data_dir, &sample)?;
                if matches!(w.kind.as_str(), "session" | "weekly") && !is_named_kimi(p) {
                    record_auto_anchor(data_dir, &history, &existing, &sample)?;
                }
            }
        }
    }
    Ok(())
}

fn record_auto_anchor(
    data_dir: &Path,
    history: &[Value],
    samples: &[QuotaSample],
    end: &QuotaSample,
) -> Result<()> {
    let end_ms = sample_time(&end.sampled_at);
    let last_checkpoint = history
        .iter()
        .find(|item| {
            item["source"] == "auto"
                && item["accountKey"] == end.account_key
                && item["window"] == end.window
        })
        .and_then(|item| item["endedAt"].as_str())
        .map_or(0, sample_time);
    let mut anchor = end;
    for earlier in samples.iter().rev().filter(|sample| {
        sample.account_key == end.account_key
            && sample.window == end.window
            && sample.source == "auto"
    }) {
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

fn load_calibrations(data_dir: &Path) -> Vec<CalibrationSession> {
    let path = estimator_dir(data_dir).join("calibration.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_calibrations(data_dir: &Path, items: &[CalibrationSession]) -> Result<()> {
    let dir = estimator_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join("calibration.json");
    let tmp = dir.join("calibration.json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(items)?)?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

fn load_history(data_dir: &Path) -> Vec<Value> {
    let path = estimator_dir(data_dir).join("history.jsonl");
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut items: Vec<Value> = BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .collect();
    items.reverse();
    items
}

fn append_history(data_dir: &Path, entry: &Value) -> Result<()> {
    let dir = estimator_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join("history.jsonl");
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{entry}")?;
    Ok(())
}

// ── HTTP Route Handlers ────────────────────────────────────────────────────────

#[derive(Default, Deserialize)]
pub struct QuotaQuery {
    #[serde(alias = "refresh")]
    pub force: Option<String>,
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
}

pub async fn quota_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<QuotaQuery>,
) -> Response {
    let force = matches!(params.force.as_deref(), Some("1" | "true"));
    let mut providers = state.quota.sample_once(force).await;
    providers.retain(|p| {
        params
            .provider
            .as_deref()
            .is_none_or(|tool| quota_path_matches(&p.provider, tool))
            && params
                .account_key
                .as_deref()
                .is_none_or(|key| p.account_key == key)
    });
    let svc = Arc::clone(&state.quota);
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let capacity = svc.compute_capacities(&providers);
        let calibrations = load_calibrations(&data_dir);
        let app = AppSettings::load_from_dir(&data_dir).unwrap_or_default();
        json!({
            "fetchedAt": Utc::now().to_rfc3339(),
            "providers": providers,
            "capacity": capacity,
            "activeCalibrations": calibrations,
            "hiddenQuotaCards": app.hidden_quota_cards,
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

#[derive(Default, Deserialize)]
pub struct SamplesQuery {
    #[serde(alias = "tool")]
    pub provider: Option<String>,
    pub window: Option<String>,
    pub hours: Option<i64>,
    pub range: Option<String>,
    #[serde(rename = "accountKey")]
    pub account_key: Option<String>,
    #[serde(rename = "changesOnly")]
    pub changes_only: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

pub async fn quota_samples_get(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplesQuery>,
) -> Response {
    let data_dir = state.usage.snapshot().data_dir;
    match tokio::task::spawn_blocking(move || {
        let hours = params
            .hours
            .unwrap_or(if params.range.as_deref() == Some("7d") {
                168
            } else {
                24
            })
            .clamp(1, 24 * 90);
        let cutoff = Utc::now().timestamp_millis() - hours * 3_600_000;
        let mut last_values = BTreeMap::new();
        let mut samples = load_samples(&data_dir);
        samples.sort_by_key(|s| sample_time(&s.sampled_at));
        samples.retain(|s| {
            sample_time(&s.sampled_at) >= cutoff
                && quota_matches(&params, &s.provider, &s.account_key, &s.window)
                && (params.changes_only.as_deref() != Some("1")
                    || last_values
                        .insert(
                            (s.provider.clone(), s.account_key.clone(), s.window.clone()),
                            (s.used_percent, s.resets_at.clone()),
                        )
                        .is_none_or(|prev| prev != (s.used_percent, s.resets_at.clone())))
        });
        let total = samples.len();
        if let Some(limit) = params.limit {
            samples = samples
                .into_iter()
                .rev()
                .skip(params.offset.unwrap_or(0))
                .take(limit.clamp(1, 500))
                .collect();
        }
        json!({ "samples": samples, "total": total })
    })
    .await
    {
        Ok(body) => Json(body).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "samples_unavailable" })),
        )
            .into_response(),
    }
}

fn sample_time(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso).map_or(0, |ts| ts.timestamp_millis())
}

fn quota_matches(params: &SamplesQuery, provider: &str, account_key: &str, window: &str) -> bool {
    params
        .provider
        .as_deref()
        .is_none_or(|tool| quota_path_matches(provider, tool))
        && params
            .account_key
            .as_deref()
            .is_none_or(|key| key == account_key)
        && params
            .window
            .as_deref()
            .is_none_or(|kind| matches!(kind, "" | "all") || kind == window)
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
            "capacity": svc.compute_capacities(&providers),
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
    if is_named_kimi(provider) || !matches!(provider.provider.as_str(), "openai" | "kimi") {
        return Err("usage_account_unavailable");
    }
    let window = provider
        .windows
        .iter()
        .find(|w| w.kind == action.window)
        .ok_or("window_not_found")?;
    let sample = QuotaSample {
        provider: provider.provider.clone(),
        window: window.kind.clone(),
        sampled_at: provider.fetched_at.clone().ok_or("quota_unavailable")?,
        used_percent: window.used_percent,
        resets_at: window.resets_at.clone(),
        account_key: provider.account_key.clone(),
        source: "manual-calibration".to_owned(),
    };
    let end = sample_time(&sample.sampled_at);
    if end == 0 || Utc::now().timestamp_millis() - end > 5 * 60_000 {
        return Err("stale_quota");
    }
    if action.action == "start" {
        if pos.is_some() {
            return Err("calibration_already_active");
        }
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
    let tokens: f64 = svc
        .load_usage_entries(start, end.saturating_add(1), &pricing)
        .iter()
        .filter(|entry| {
            entry.time > start
                && entry.time <= end
                && estimator::belongs_to_provider(entry, &sample.provider)
        })
        .map(UsageEntry::total_tokens)
        .sum();
    if tokens < 10_000.0 {
        return Err("calibration_usage_too_low");
    }
    append_history(
        data_dir,
        &json!({
            "id": session.id,
            "provider": session.provider,
            "accountKey": session.account_key,
            "window": session.window,
            "source": "manual-calibration",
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

fn calibration_delta(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calibration_rejects_reset_short_window_and_small_delta() {
        let session = CalibrationSession {
            id: "codex-1".into(),
            provider: "openai".into(),
            window: "session".into(),
            started_at: "2026-12-11T00:00:00Z".into(),
            start_used_percent: 10.0,
            start_resets_at: Some("2026-12-11T01:00:00Z".into()),
            account_key: "openai:default".into(),
        };
        let mut sample = QuotaSample {
            provider: session.provider.clone(),
            window: session.window.clone(),
            sampled_at: "2026-12-11T00:04:59Z".into(),
            used_percent: 11.0,
            resets_at: session.start_resets_at.clone(),
            account_key: session.account_key.clone(),
            source: "manual-calibration".into(),
        };
        assert_eq!(
            calibration_delta(&session, &sample),
            Err("calibration_too_short")
        );
        sample.sampled_at = "2026-12-11T00:05:00Z".into();
        sample.used_percent = 10.99;
        assert_eq!(
            calibration_delta(&session, &sample),
            Err("calibration_delta_too_low")
        );
        sample.used_percent = 11.0;
        assert_eq!(calibration_delta(&session, &sample), Ok(1.0));
        sample.resets_at = Some("2026-12-11T06:00:00Z".into());
        assert_eq!(
            calibration_delta(&session, &sample),
            Err("calibration_window_reset")
        );
    }

    #[test]
    fn sampler_separates_accounts_and_compacts_expired_observations() -> Result<()> {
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
            },
        )?;
        let mut other = quota.clone();
        other.account_key = "kimi:beta".into();
        record_auto_samples(data.path(), std::slice::from_ref(&quota))?;
        record_auto_samples(data.path(), &[quota, other])?;
        let raw = fs::read_to_string(estimator_dir(data.path()).join("samples.jsonl"))?;
        let samples = raw
            .lines()
            .map(serde_json::from_str::<QuotaSample>)
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(
            samples
                .iter()
                .map(|s| s.account_key.as_str())
                .collect::<Vec<_>>(),
            ["kimi:alpha", "kimi:beta"]
        );
        Ok(())
    }
}
