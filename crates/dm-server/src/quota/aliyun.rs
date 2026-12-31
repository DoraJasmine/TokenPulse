//! Alibaba Cloud Bailian (Model Studio) account balance & cash voucher quota
//! via read-only `BssOpenApi` (`QueryAccountBalance` + `QueryCashCoupons`).
//!
//! Uses `ACS3-HMAC-SHA256` (V3) request signing over HTTPS directly against
//! `https://business.aliyuncs.com/` with zero intermediate proxy.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::collect::private_account_key;
use super::registry::{self, QuotaProviderDef};
use super::{
    ProviderQuota, QuotaBalance, QuotaBalanceDetail, QuotaService, default_local_device,
    default_local_device_label, store,
};

const BSS_HOST: &str = "business.aliyuncs.com";
const BSS_VERSION: &str = "2017-12-14";
const ACS3_ALGORITHM: &str = "ACS3-HMAC-SHA256";
const ACS3_SIGNED_HEADERS: &str =
    "host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version";
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const REUSE_FOR: Duration = Duration::from_secs(10 * 60);
const SOURCE: &str = "bss-openapi";

fn def() -> &'static QuotaProviderDef {
    registry::provider_def("aliyun").expect("aliyun is registered")
}

#[derive(Debug, Clone, PartialEq)]
struct AccountBalance {
    available_amount: f64,
    available_cash_amount: f64,
    credit_amount: f64,
    currency: String,
}

#[derive(Debug, Clone, PartialEq)]
struct CashCoupon {
    coupon_no: String,
    balance: f64,
    nominal_value: f64,
    status: String,
    expiry_time: Option<String>,
    description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BssApiError {
    reason: String,
}

#[derive(Debug, Clone)]
struct SignedRequest {
    url: String,
    headers: Vec<(&'static str, String)>,
    #[cfg(test)]
    hashed_canonical_request: String,
    #[cfg(test)]
    signature: String,
    #[cfg(test)]
    authorization: String,
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn hmac_sha256_hex(secret: &str, message: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, message.as_bytes());
    hex::encode(tag.as_ref())
}

fn random_nonce_hex() -> String {
    let rng = SystemRandom::new();
    let mut bytes = [0_u8; 16];
    if rng.fill(&mut bytes).is_ok() {
        return hex::encode(bytes);
    }
    let fallback = format!(
        "tp-{}",
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    );
    sha256_hex(&fallback)[..32].to_owned()
}

/// RFC3986 percent-encoding required by Alibaba Cloud ACS3 signatures.
fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(char::from(*byte));
        } else {
            out.push('%');
            let hi = byte >> 4;
            let lo = byte & 0x0f;
            out.push(hex_upper(hi));
            out.push(hex_upper(lo));
        }
    }
    out
}

const fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

fn build_canonical_query(params: &BTreeMap<&str, &str>) -> String {
    let mut encoded: Vec<(String, String)> = params
        .iter()
        .map(|(k, v)| (percent_encode(k), percent_encode(v)))
        .collect();
    encoded.sort();
    encoded
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

struct SignInput<'a> {
    access_key_id: &'a str,
    access_key_secret: &'a str,
    host: &'a str,
    action: &'a str,
    version: &'a str,
    params: &'a BTreeMap<&'a str, &'a str>,
    utc_date: &'a str,
    nonce: &'a str,
}

fn build_signed_request(input: &SignInput<'_>) -> SignedRequest {
    let canonical_query = build_canonical_query(input.params);
    let host_lower = input.host.trim().to_ascii_lowercase();
    let action_trimmed = input.action.trim();
    let version_trimmed = input.version.trim();

    let canonical_headers = format!(
        "host:{host_lower}\n\
         x-acs-action:{action_trimmed}\n\
         x-acs-content-sha256:{EMPTY_SHA256}\n\
         x-acs-date:{}\n\
         x-acs-signature-nonce:{}\n\
         x-acs-version:{version_trimmed}\n",
        input.utc_date, input.nonce
    );

    let canonical_request = format!(
        "POST\n/\n{canonical_query}\n{canonical_headers}\n{ACS3_SIGNED_HEADERS}\n{EMPTY_SHA256}"
    );
    let hashed_canonical_request = sha256_hex(&canonical_request);
    let string_to_sign = format!("{ACS3_ALGORITHM}\n{hashed_canonical_request}");
    let signature = hmac_sha256_hex(input.access_key_secret, &string_to_sign);
    let authorization = format!(
        "{ACS3_ALGORITHM} Credential={},SignedHeaders={ACS3_SIGNED_HEADERS},Signature={signature}",
        input.access_key_id
    );

    let url = if canonical_query.is_empty() {
        format!("https://{host_lower}/")
    } else {
        format!("https://{host_lower}/?{canonical_query}")
    };

    let headers = vec![
        ("x-acs-action", action_trimmed.to_owned()),
        ("x-acs-version", version_trimmed.to_owned()),
        ("x-acs-date", input.utc_date.to_owned()),
        ("x-acs-signature-nonce", input.nonce.to_owned()),
        ("x-acs-content-sha256", EMPTY_SHA256.to_owned()),
        ("authorization", authorization.clone()),
        ("accept", "application/json".to_owned()),
    ];

    SignedRequest {
        url,
        headers,
        #[cfg(test)]
        hashed_canonical_request,
        #[cfg(test)]
        signature,
        #[cfg(test)]
        authorization,
    }
}

/// Fetch the Alibaba Cloud Bailian balance + cash voucher card for one configured RAM account.
pub(crate) async fn fetch(
    svc: &QuotaService,
    label: &str,
    access_key_id: &str,
    access_key_secret: &str,
    force: bool,
) -> ProviderQuota {
    let account_key = private_account_key("aliyun", access_key_id.as_bytes());
    let lane_key = format!("aliyun:{account_key}");
    let card_label = clean_card_label(label);
    let now = Instant::now();

    if !force {
        let cached = svc
            .aliyun_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&account_key)
            .cloned();
        if let Some((at, mut card)) = cached
            && card.available
            && at.elapsed() < REUSE_FOR
        {
            card.label = card_label;
            return card;
        }
    }

    if !svc.backoff.can_run(&lane_key, now, force) {
        let reason = svc
            .backoff
            .last_reason(&lane_key)
            .unwrap_or_else(|| "http_429".to_owned());
        return cached_fallback(svc, &account_key, &card_label, &reason)
            .await
            .unwrap_or_else(|| unavailable(&account_key, &card_label, &reason));
    }

    let (balance_res, voucher_res) = tokio::join!(
        call_bss_action(
            &svc.http,
            access_key_id,
            access_key_secret,
            "QueryAccountBalance"
        ),
        call_bss_action(
            &svc.http,
            access_key_id,
            access_key_secret,
            "QueryCashCoupons"
        ),
    );

    let balance = balance_res.as_ref().ok().and_then(parse_account_balance);
    let coupons = voucher_res.as_ref().ok().map(parse_cash_coupons);
    let balance_err = balance_res.err();
    let voucher_err = voucher_res.err();

    let fresh = build_card(
        &account_key,
        &card_label,
        balance.as_ref(),
        balance_err.as_ref(),
        coupons.as_deref(),
        voucher_err.as_ref(),
    );

    if fresh.available {
        svc.backoff.record_success(&lane_key);
        svc.aliyun_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(account_key, (Instant::now(), fresh.clone()));
        return fresh;
    }

    let reason = fresh
        .reason
        .clone()
        .unwrap_or_else(|| "fetch_failed".to_owned());
    svc.backoff.record_failure(&lane_key, &reason, None, now);
    if let Some(cached) = cached_fallback(svc, &account_key, &card_label, &reason).await {
        return cached;
    }
    fresh
}

async fn call_bss_action(
    http: &reqwest::Client,
    access_key_id: &str,
    access_key_secret: &str,
    action: &str,
) -> Result<Value, BssApiError> {
    let utc_date = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let nonce = random_nonce_hex();
    let empty_params = BTreeMap::new();
    let signed = build_signed_request(&SignInput {
        access_key_id,
        access_key_secret,
        host: BSS_HOST,
        action,
        version: BSS_VERSION,
        params: &empty_params,
        utc_date: &utc_date,
        nonce: &nonce,
    });

    let mut req = http.post(&signed.url);
    for (name, val) in &signed.headers {
        req = req.header(*name, val);
    }

    let resp = req.send().await.map_err(|err| {
        let reason = if err.is_timeout() {
            "timeout"
        } else {
            "fetch_failed"
        };
        BssApiError {
            reason: reason.to_owned(),
        }
    })?;

    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|_| BssApiError {
        reason: "fetch_failed".to_owned(),
    })?;

    parse_bss_envelope(&text, status)
}

fn parse_bss_envelope(body: &str, http_status: u16) -> Result<Value, BssApiError> {
    let parsed: Value = serde_json::from_str(body).map_err(|_| BssApiError {
        reason: if http_status == 429 {
            "http_429".to_owned()
        } else {
            "fetch_failed".to_owned()
        },
    })?;

    if parsed.get("Success").and_then(Value::as_bool) == Some(true) {
        return Ok(parsed.get("Data").cloned().unwrap_or(Value::Null));
    }

    let code = parsed
        .get("Code")
        .and_then(Value::as_str)
        .map_or_else(|| format!("HTTP_{http_status}"), str::to_owned);
    let reason = map_aliyun_error_reason(&code, http_status);
    Err(BssApiError { reason })
}

fn map_aliyun_error_reason(code: &str, http_status: u16) -> String {
    match code.trim() {
        "NotAuthorized" | "NoPermission" | "Forbidden.RAM" | "Forbidden" => {
            "aliyun_not_authorized".to_owned()
        }
        "InvalidAccessKeyId.NotFound" | "InvalidAccessKeyId" => "aliyun_invalid_key".to_owned(),
        "SignatureDoesNotMatch" | "InvalidAccessKeySecret" => {
            "aliyun_signature_mismatch".to_owned()
        }
        "AuthSiteFail" => "aliyun_site_mismatch".to_owned(),
        "Throttling" | "Throttling.User" => "http_429".to_owned(),
        _ if http_status == 401 => "http_401".to_owned(),
        _ if http_status == 403 => "aliyun_not_authorized".to_owned(),
        _ if http_status == 429 => "http_429".to_owned(),
        _ => "fetch_failed".to_owned(),
    }
}

fn parse_amount(value: Option<&Value>) -> Option<f64> {
    let val = value?;
    let parsed = val.as_f64().or_else(|| {
        let cleaned = val.as_str()?.replace(',', "");
        cleaned.trim().parse::<f64>().ok()
    })?;
    parsed.is_finite().then_some(parsed)
}

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    reason = "currency amounts in cents fit well within i64 and f64 precision"
)]
fn sum_amounts_cents(values: impl IntoIterator<Item = f64>) -> f64 {
    let cents: i64 = values
        .into_iter()
        .filter(|v| v.is_finite())
        .map(|v| (v * 100.0).round() as i64)
        .sum();
    cents as f64 / 100.0
}

fn parse_account_balance(data: &Value) -> Option<AccountBalance> {
    let obj = data.as_object()?;
    let available_amount = parse_amount(obj.get("AvailableAmount"))?;
    let available_cash_amount = parse_amount(obj.get("AvailableCashAmount")).unwrap_or(0.0);
    let credit_amount = parse_amount(obj.get("CreditAmount")).unwrap_or(0.0);
    let currency = obj
        .get("Currency")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_alphabetic()))
        .map_or_else(|| "CNY".to_owned(), str::to_ascii_uppercase);

    Some(AccountBalance {
        available_amount,
        available_cash_amount,
        credit_amount,
        currency,
    })
}

fn clean_opt_str(value: Option<&Value>) -> Option<String> {
    let s = value?.as_str()?.trim();
    (!s.is_empty()).then(|| s.to_owned())
}

fn parse_cash_coupons(data: &Value) -> Vec<CashCoupon> {
    let Some(list) = data.get("CashCoupon").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let balance = parse_amount(obj.get("Balance")).unwrap_or(0.0).max(0.0);
        let nominal_value = parse_amount(obj.get("NominalValue"))
            .unwrap_or(balance)
            .max(0.0);
        let status = clean_opt_str(obj.get("Status")).unwrap_or_else(|| "Unknown".to_owned());
        let coupon_no = clean_opt_str(obj.get("CashCouponNo"))
            .or_else(|| clean_opt_str(obj.get("CashCouponId")))
            .unwrap_or_else(|| format!("coupon-{}", idx + 1));
        out.push(CashCoupon {
            coupon_no,
            balance,
            nominal_value,
            status,
            expiry_time: clean_opt_str(obj.get("ExpiryTime")),
            description: clean_opt_str(obj.get("Description")),
        });
    }
    out.sort_by(|a, b| {
        let a_avail = u8::from(a.status != "Available");
        let b_avail = u8::from(b.status != "Available");
        a_avail.cmp(&b_avail).then_with(|| {
            let a_exp = a.expiry_time.as_deref().unwrap_or("9999-12-31T23:59:59Z");
            let b_exp = b.expiry_time.as_deref().unwrap_or("9999-12-31T23:59:59Z");
            a_exp.cmp(b_exp)
        })
    });
    out
}

fn currency_symbol(currency: &str) -> &'static str {
    match currency {
        "CNY" | "RMB" | "JPY" => "¥",
        "USD" => "$",
        _ => "",
    }
}

fn format_money(currency: &str, amount: f64) -> String {
    let sym = currency_symbol(currency);
    if sym.is_empty() {
        format!("{amount:.2} {currency}")
    } else if amount < 0.0 {
        format!("-{sym}{:.2}", amount.abs())
    } else {
        format!("{sym}{amount:.2}")
    }
}

fn format_expiry_date(iso: Option<&str>) -> Option<String> {
    let raw = iso?;
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Some(dt.format("%Y-%m-%d").to_string());
    }
    let prefix: String = raw.chars().take(10).collect();
    (prefix.len() == 10).then_some(prefix)
}

fn clean_card_label(label: &str) -> String {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        def().label.to_owned()
    } else {
        trimmed.chars().take(60).collect()
    }
}

fn base(account_key: &str, label: &str, fetched_at: Option<String>) -> ProviderQuota {
    ProviderQuota {
        provider: def().id.to_owned(),
        tool: def().id.to_owned(),
        label: label.to_owned(),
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

fn unavailable(account_key: &str, label: &str, reason: &str) -> ProviderQuota {
    let mut card = base(account_key, label, None);
    card.reason = Some(reason.to_owned());
    card
}

fn build_account_balance_item(bal: &AccountBalance, currency: &str) -> QuotaBalance {
    let caption = if bal.available_amount < 0.0 {
        "当前已欠费，请及时充值".to_owned()
    } else if bal.credit_amount > 0.0 {
        format!(
            "现金 {} · 信控 {}",
            format_money(currency, bal.available_cash_amount),
            format_money(currency, bal.credit_amount)
        )
    } else {
        format!("现金 {}", format_money(currency, bal.available_cash_amount))
    };

    let details = vec![
        QuotaBalanceDetail {
            label: "币种".to_owned(),
            value: currency.to_owned(),
        },
        QuotaBalanceDetail {
            label: "可用额度".to_owned(),
            value: format_money(currency, bal.available_amount),
        },
        QuotaBalanceDetail {
            label: "现金余额".to_owned(),
            value: format_money(currency, bal.available_cash_amount),
        },
        QuotaBalanceDetail {
            label: "信控额度".to_owned(),
            value: format_money(currency, bal.credit_amount),
        },
    ];

    QuotaBalance {
        currency: currency.to_owned(),
        total: bal.available_amount,
        granted: None,
        topped_up: Some(bal.available_cash_amount),
        limit: None,
        label: Some("可用额度".to_owned()),
        caption: Some(caption),
        details: Some(details),
    }
}

fn build_voucher_balance_item(list: &[CashCoupon], currency: &str) -> QuotaBalance {
    let active: Vec<&CashCoupon> = list.iter().filter(|c| c.status == "Available").collect();
    let voucher_total = sum_amounts_cents(active.iter().map(|c| c.balance));
    let nominal_total = sum_amounts_cents(active.iter().map(|c| c.nominal_value));
    let limit = (nominal_total > 0.0).then_some(nominal_total);
    let earliest_expiry = active
        .iter()
        .filter_map(|c| format_expiry_date(c.expiry_time.as_deref()))
        .min();
    let caption = if active.is_empty() {
        "暂无有效代金券".to_owned()
    } else if let Some(exp) = earliest_expiry.as_deref() {
        format!("{} 张有效券 · 至 {exp}", active.len())
    } else {
        format!("{} 张有效券", active.len())
    };

    let mut details = vec![QuotaBalanceDetail {
        label: "有效代金券".to_owned(),
        value: if let Some(total_limit) = limit {
            format!(
                "{} 张 · {} / {}",
                active.len(),
                format_money(currency, voucher_total),
                format_money(currency, total_limit)
            )
        } else {
            format!(
                "{} 张 · 合计 {}",
                active.len(),
                format_money(currency, voucher_total)
            )
        },
    }];
    for coupon in active.iter().take(6) {
        let name = coupon.description.as_deref().map_or_else(
            || coupon.coupon_no.clone(),
            |d| d.chars().take(18).collect(),
        );
        let exp_suffix = format_expiry_date(coupon.expiry_time.as_deref())
            .map_or_else(String::new, |d| format!(" · 至 {d}"));
        details.push(QuotaBalanceDetail {
            label: name,
            value: format!(
                "{} / {}{exp_suffix}",
                format_money(currency, coupon.balance),
                format_money(currency, coupon.nominal_value)
            ),
        });
    }
    if active.len() > 6 {
        details.push(QuotaBalanceDetail {
            label: "其余".to_owned(),
            value: format!("另有 {} 张有效券", active.len() - 6),
        });
    }

    QuotaBalance {
        currency: currency.to_owned(),
        total: voucher_total,
        granted: Some(voucher_total),
        topped_up: None,
        limit,
        label: Some("代金券余额".to_owned()),
        caption: Some(caption),
        details: Some(details),
    }
}

fn build_card(
    account_key: &str,
    label: &str,
    balance: Option<&AccountBalance>,
    balance_err: Option<&BssApiError>,
    coupons: Option<&[CashCoupon]>,
    voucher_err: Option<&BssApiError>,
) -> ProviderQuota {
    if balance.is_none() && coupons.is_none() {
        let reason = balance_err
            .or(voucher_err)
            .map_or("fetch_failed", |e| e.reason.as_str());
        return unavailable(account_key, label, reason);
    }

    let currency = balance.map_or_else(|| "CNY".to_owned(), |b| b.currency.clone());
    let mut items = Vec::new();
    if let Some(bal) = balance {
        items.push(build_account_balance_item(bal, &currency));
    }
    if let Some(list) = coupons {
        items.push(build_voucher_balance_item(list, &currency));
    }

    let mut card = base(account_key, label, Some(Utc::now().to_rfc3339()));
    card.available = !items.is_empty();
    card.balances = Some(items);
    if let Some(err) = balance_err.or(voucher_err) {
        card.last_error = Some(err.reason.clone());
    }
    card
}

async fn cached_fallback(
    svc: &QuotaService,
    account_key: &str,
    label: &str,
    reason: &str,
) -> Option<ProviderQuota> {
    let mem_fallback = svc
        .aliyun_cache
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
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
        label.clone_into(&mut cached.label);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_official_alibaba_cloud_acs3_test_vector() {
        let mut params = BTreeMap::new();
        params.insert("RegionId", "cn-shanghai");
        params.insert(
            "ImageId",
            "win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd",
        );

        let signed = build_signed_request(&SignInput {
            access_key_id: "YourAccessKeyId",
            access_key_secret: "YourAccessKeySecret",
            host: "ecs.cn-shanghai.aliyuncs.com",
            action: "RunInstances",
            version: "2014-05-26",
            params: &params,
            utc_date: "2023-10-26T10:22:32Z",
            nonce: "3156853299f313e23d1673dc12e1703d",
        });

        assert_eq!(
            signed.hashed_canonical_request,
            "7ea06492da5221eba5297e897ce16e55f964061054b7695beedaac1145b1e259"
        );
        assert_eq!(
            signed.signature,
            "06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0"
        );
        assert_eq!(
            signed.authorization,
            format!(
                "ACS3-HMAC-SHA256 Credential=YourAccessKeyId,SignedHeaders={ACS3_SIGNED_HEADERS},Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0"
            )
        );
    }

    #[test]
    fn parses_balance_and_vouchers_into_multi_balance_card() {
        let balance_data = serde_json::json!({
            "AvailableAmount": "6.98",
            "AvailableCashAmount": "6.98",
            "CreditAmount": "0.00",
            "Currency": "CNY"
        });
        let coupon_data = serde_json::json!({
            "CashCoupon": [
                {
                    "CashCouponNo": "894181990223",
                    "Balance": "57.22",
                    "NominalValue": "300.00",
                    "Status": "Available",
                    "ExpiryTime": "2027-06-17T15:59:59Z",
                    "Description": "阿里云云工开物学生专属代金券"
                },
                {
                    "CashCouponNo": "909401640223",
                    "Balance": "15.00",
                    "NominalValue": "15.00",
                    "Status": "Expired",
                    "ExpiryTime": "2026-09-02T15:59:59Z"
                }
            ]
        });

        let bal = parse_account_balance(&balance_data).expect("balance parses");
        let coupons = parse_cash_coupons(&coupon_data);
        let card = build_card(
            "aliyun:default:1234567890abcdef",
            "阿里云百炼",
            Some(&bal),
            None,
            Some(&coupons),
            None,
        );

        assert!(card.available);
        assert!(card.windows.is_empty());
        let balances = card.balances.expect("balances present");
        assert_eq!(balances.len(), 2);
        assert_eq!(balances[0].label.as_deref(), Some("可用额度"));
        assert!((balances[0].total - 6.98).abs() < 1e-9);
        assert_eq!(balances[0].limit, None);
        assert_eq!(balances[1].label.as_deref(), Some("代金券余额"));
        assert!((balances[1].total - 57.22).abs() < 1e-9);
        assert_eq!(balances[1].limit, Some(300.0));
        assert_eq!(
            balances[1].caption.as_deref(),
            Some("1 张有效券 · 至 2027-06-17")
        );
    }

    #[test]
    fn maps_bss_errors_and_isolates_partial_voucher_failure() {
        let err = parse_bss_envelope(
            r#"{"Success":false,"Code":"NotAuthorized","Message":"Denied"}"#,
            403,
        )
        .expect_err("should fail");
        assert_eq!(err.reason, "aliyun_not_authorized");

        let bal = AccountBalance {
            available_amount: 12.5,
            available_cash_amount: 12.5,
            credit_amount: 0.0,
            currency: "CNY".to_owned(),
        };
        let card = build_card(
            "aliyun:default:1234567890abcdef",
            "阿里云百炼",
            Some(&bal),
            None,
            None,
            Some(&err),
        );
        assert!(card.available);
        assert_eq!(card.balances.as_ref().map(Vec::len), Some(1));
        assert_eq!(card.last_error.as_deref(), Some("aliyun_not_authorized"));
    }
}
