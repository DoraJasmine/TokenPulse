//! The `DeepSeek` account balance behind the API key dsh uses.
//!
//! The quota of a `DeepSeek` account is money rather than a time window: the
//! account holds a balance that requests draw from. The card reports the balance
//! and no windows, so nothing samples it and no trend is drawn for it.

use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::Value;

use super::collect::{fetch_quota_json_with_retry_after, private_account_key};
use super::registry::{self, QuotaProviderDef};
use super::{
    ProviderQuota, QuotaBalance, QuotaService, default_local_device, default_local_device_label,
    store,
};

/// Where `DeepSeek` reports the balance of the account an API key belongs to.
const BALANCE_URL: &str = "https://api.deepseek.com/user/balance";
/// How long an answer is reused. The sampler runs every minute, but a balance
/// only changes when requests are made or money is added.
const REUSE_FOR: Duration = Duration::from_secs(10 * 60);
/// Source tag on the card.
const SOURCE: &str = "api-key";

fn def() -> &'static QuotaProviderDef {
    registry::provider_def("deepseek").expect("deepseek is registered")
}

/// The card of the `DeepSeek` account a key belongs to. An answer from the last
/// ten minutes is reused unless `force` is set, as an explicit refresh does.
pub(crate) async fn fetch(svc: &QuotaService, key: &str, force: bool) -> ProviderQuota {
    let account_key = private_account_key("deepseek", key.as_bytes());
    let lane_key = format!("deepseek:{account_key}");
    let now = Instant::now();
    if !force {
        let cached = svc.deepseek_cache.lock().await.get(&account_key).cloned();
        if let Some((at, card)) = cached
            && card.available
            && at.elapsed() < REUSE_FOR
        {
            return card;
        }
    }
    if !svc.backoff.can_run(&lane_key, now, force) {
        let reason = svc
            .backoff
            .last_reason(&lane_key)
            .unwrap_or_else(|| "http_429".to_owned());
        return cached_fallback(svc, &account_key, &reason)
            .await
            .unwrap_or_else(|| unavailable(&account_key, &reason));
    }
    let (fresh, retry_after) =
        match fetch_quota_json_with_retry_after(svc.http.get(BALANCE_URL).bearer_auth(key)).await {
            Ok(body) => (with_balances(&account_key, parse(&body)), None),
            Err((reason, retry_after)) => (unavailable(&account_key, &reason), retry_after),
        };
    if fresh.available {
        svc.backoff.record_success(&lane_key);
        svc.deepseek_cache
            .lock()
            .await
            .insert(account_key, (Instant::now(), fresh.clone()));
        return fresh;
    }
    let reason = fresh
        .reason
        .clone()
        .unwrap_or_else(|| "fetch_failed".to_owned());
    svc.backoff
        .record_failure(&lane_key, &reason, retry_after, now);
    if let Some(cached) = cached_fallback(svc, &account_key, &reason).await {
        return cached;
    }
    fresh
}

async fn cached_fallback(
    svc: &QuotaService,
    account_key: &str,
    reason: &str,
) -> Option<ProviderQuota> {
    let mem_fallback = svc
        .deepseek_cache
        .lock()
        .await
        .get(account_key)
        .filter(|(_, card)| card.available && card.has_reading())
        .map(|(_, card)| card.clone());
    let data_dir = svc.usage.snapshot().data_dir;
    let fallback = if let Some(card) = mem_fallback {
        Some(card)
    } else {
        let key_clone = account_key.to_owned();
        tokio::task::spawn_blocking(move || store::read_cached_provider(&data_dir, &key_clone))
            .await
            .ok()
            .flatten()
    };
    fallback.map(|mut cached| {
        cached.reason = Some(if reason.starts_with("cached_") {
            reason.to_owned()
        } else {
            format!("cached_{reason}")
        });
        cached.last_error = Some(reason.to_owned());
        cached.freshness = Some("cached".to_owned());
        cached
    })
}

/// The card for a device where dsh has stored no `DeepSeek` key.
pub(crate) fn no_credentials() -> ProviderQuota {
    let mut card = base("deepseek:default", None);
    card.reason = Some("no_credentials".to_owned());
    card
}

fn base(account_key: &str, fetched_at: Option<String>) -> ProviderQuota {
    ProviderQuota {
        provider: def().id.to_owned(),
        tool: def().tool.map_or(def().id, dm_core::Tool::id).to_owned(),
        label: def().label.to_owned(),
        available: false,
        reason: None,
        source: Some(SOURCE.to_owned()),
        plan_type: None,
        credits_balance: None,
        reset_credits: None,
        account_key: account_key.to_owned(),
        fetched_at,
        windows: Vec::new(),
        balances: None,
        device: default_local_device(),
        device_label: default_local_device_label(),
        account_state: None,
        transport_source: None,
        freshness: None,
        last_error: None,
    }
}

fn with_balances(account_key: &str, balances: Vec<QuotaBalance>) -> ProviderQuota {
    let mut card = base(account_key, Some(Utc::now().to_rfc3339()));
    if balances.is_empty() {
        card.reason = Some("balance_unavailable".to_owned());
    } else {
        card.available = true;
        card.balances = Some(balances);
    }
    card
}

fn unavailable(account_key: &str, reason: &str) -> ProviderQuota {
    let mut card = base(account_key, None);
    card.reason = Some(reason.to_owned());
    card
}

/// The balances of the account, one per currency. Entries this build cannot
/// read are left out.
fn parse(body: &Value) -> Vec<QuotaBalance> {
    body.get("balance_infos")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|info| {
            let currency = info.get("currency")?.as_str()?.trim();
            if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_alphabetic()) {
                return None;
            }
            Some(QuotaBalance {
                currency: currency.to_ascii_uppercase(),
                total: amount(info, "total_balance")?,
                granted: amount(info, "granted_balance"),
                topped_up: amount(info, "topped_up_balance"),
                limit: None,
                label: None,
                caption: None,
                details: None,
            })
        })
        .collect()
}

/// An amount `DeepSeek` reports, which arrives as a string.
fn amount(info: &Value, key: &str) -> Option<f64> {
    let value = info.get(key)?;
    let number = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse::<f64>().ok())?;
    (number.is_finite() && number >= 0.0).then_some(number)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_balances_of_each_currency_are_read_from_the_response() {
        let body = serde_json::json!({
            "is_available": true,
            "balance_infos": [
                {
                    "currency": "CNY",
                    "total_balance": "4.08",
                    "granted_balance": "0.00",
                    "topped_up_balance": "4.08"
                },
                {
                    "currency": "usd",
                    "total_balance": 1.5,
                    "granted_balance": "0.5",
                    "topped_up_balance": 1
                }
            ]
        });
        assert_eq!(
            parse(&body),
            vec![
                QuotaBalance {
                    currency: "CNY".to_owned(),
                    total: 4.08,
                    granted: Some(0.0),
                    topped_up: Some(4.08),
                    limit: None,
                    label: None,
                    caption: None,
                    details: None,
                },
                QuotaBalance {
                    currency: "USD".to_owned(),
                    total: 1.5,
                    granted: Some(0.5),
                    topped_up: Some(1.0),
                    limit: None,
                    label: None,
                    caption: None,
                    details: None,
                },
            ]
        );
    }

    #[test]
    fn entries_that_cannot_be_read_are_left_out() {
        let body = serde_json::json!({
            "balance_infos": [
                { "currency": "<script>", "total_balance": "1.00" },
                { "currency": "CNY", "total_balance": "not a number" },
                { "currency": "CNY", "total_balance": "-1.00" },
                { "currency": "CNY" }
            ]
        });
        assert_eq!(parse(&body), [] as [QuotaBalance; 0]);
        assert_eq!(parse(&serde_json::json!({ "is_available": false })), []);
        assert_eq!(
            parse(&serde_json::json!({ "balance_infos": {} })),
            [] as [QuotaBalance; 0]
        );
    }

    #[test]
    fn a_card_with_balances_is_available_and_one_without_says_so() {
        let balance = QuotaBalance {
            currency: "CNY".to_owned(),
            total: 4.08,
            granted: None,
            topped_up: None,
            limit: None,
            label: None,
            caption: None,
            details: None,
        };
        let card = with_balances("deepseek:default:1111222233334444", vec![balance.clone()]);
        assert!(card.available);
        assert_eq!(card.reason, None);
        assert_eq!(card.balances, Some(vec![balance]));
        // A balance is not a window: nothing samples it.
        assert!(card.windows.is_empty());
        assert!(card.fetched_at.is_some());
        assert_eq!(card.tool, "dsh");
        assert_eq!(card.label, "DeepSeek");
        assert_eq!(card.source.as_deref(), Some("api-key"));

        let empty = with_balances("deepseek:default:1111222233334444", Vec::new());
        assert!(!empty.available);
        assert_eq!(empty.reason.as_deref(), Some("balance_unavailable"));
        assert_eq!(empty.balances, None);
    }

    #[test]
    fn a_failed_request_keeps_the_account_and_reports_why() {
        let card = unavailable("deepseek:default:1111222233334444", "http_401");
        assert!(!card.available);
        assert_eq!(card.reason.as_deref(), Some("http_401"));
        assert_eq!(card.fetched_at, None);
        assert_eq!(card.account_key, "deepseek:default:1111222233334444");
    }

    #[test]
    fn the_account_key_identifies_the_key_without_revealing_it() {
        let first = private_account_key("deepseek", b"sk-first");
        let second = private_account_key("deepseek", b"sk-second");
        assert_eq!(first, "deepseek:default:2a19f16bb2586edf");
        assert_ne!(first, second);
        assert!(!first.contains("sk-first"));
        let card = no_credentials();
        assert_eq!(card.account_key, "deepseek:default");
        assert_eq!(card.reason.as_deref(), Some("no_credentials"));
    }
}
