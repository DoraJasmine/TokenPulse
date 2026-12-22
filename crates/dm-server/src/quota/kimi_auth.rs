use std::borrow::Cow;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

use super::HTTP_TIMEOUT;

const DEFAULT_OAUTH_HOST: &str = "https://auth.kimi.com";
const FALLBACK_OAUTH_HOST: &str = "https://auth.kimi.ai";
const DEFAULT_USAGE_BASE_URL: &str = "https://api.kimi.com/coding/v1";
const CLIENT_ID: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";
const REFRESH_MARGIN_SECS: f64 = 30.0;
const DEFAULT_LIFETIME_SECS: u64 = 900;

static REFRESH_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn refresh_lock() -> &'static tokio::sync::Mutex<()> {
    REFRESH_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub(super) struct ResolvedKimiAuth {
    pub bearer: String,
    pub root: PathBuf,
    pub usage_url: String,
}

/// Extract a stable account identifier (`user_id` or `sub`) from a Kimi OAuth JWT payload
/// without exposing the raw token or verifying external signatures.
pub(super) fn extract_jwt_user_id(token: &str) -> Option<String> {
    let payload_b64 = token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    for key in ["user_id", "sub"] {
        if let Some(val) = claims.get(key).and_then(Value::as_str) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn extract_jwt_exp(token: &str) -> Option<f64> {
    let payload_b64 = token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    seconds(&claims["exp"]).filter(|v| *v > 0.0)
}

fn expanded_kimi_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = roots.to_vec();
    for root in roots {
        if root
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(".kimi-code"))
        {
            if let Some(parent) = root.parent() {
                let sibling = parent.join(".kimi");
                if !out.iter().any(|existing| existing == &sibling) {
                    out.push(sibling);
                }
            }
        }
    }
    out
}

/// Best-effort read of `user_id`/`sub` from any existing `kimi-code.json` (even if expired)
/// so cached quota snapshots and cross-device same-account matching keep a stable identity.
pub(super) fn peek_jwt_user_id(roots: &[PathBuf]) -> Option<String> {
    for root in expanded_kimi_roots(roots) {
        let path = root.join("credentials").join("kimi-code.json");
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if let Some(token) = value.get("access_token").and_then(Value::as_str) {
            if let Some(uid) = extract_jwt_user_id(token) {
                return Some(uid);
            }
        }
    }
    None
}

fn read_kimi_endpoints(root: &Path) -> (String, String) {
    let cfg_path = root.join("config.toml");
    let parsed = fs::read_to_string(cfg_path)
        .ok()
        .and_then(|raw| toml::from_str::<toml::Value>(&raw).ok());
    let managed = parsed
        .as_ref()
        .and_then(|v| v.get("providers"))
        .and_then(|p| p.get("managed:kimi-code"));
    let oauth_host = managed
        .and_then(|m| m.get("oauth"))
        .and_then(|o| o.get("oauth_host"))
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
        .unwrap_or(DEFAULT_OAUTH_HOST)
        .trim_end_matches('/')
        .to_owned();
    let base_url = managed
        .and_then(|m| m.get("base_url"))
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
        .unwrap_or(DEFAULT_USAGE_BASE_URL)
        .trim_end_matches('/');
    let usage_url = format!("{base_url}/usages");
    (oauth_host, usage_url)
}

/// Finds all usable Kimi CLI credentials in root order and renews them if needed.
/// Serialized with an in-process mutex to prevent concurrent rotating-refresh-token races.
pub(super) async fn access_tokens(
    client: &Client,
    roots: &[PathBuf],
    force_refresh: bool,
) -> Result<Vec<ResolvedKimiAuth>, String> {
    let _guard = refresh_lock().lock().await;
    let roots = roots.to_vec();
    let discovered =
        tokio::task::spawn_blocking(move || find_all_credentials(&roots, force_refresh))
            .await
            .map_err(|_| "credentials_read_failed")??;
    let mut resolved = Vec::with_capacity(discovered.len());
    let mut last_err = None;
    for (root, path, credential, oauth_host, usage_url) in discovered {
        let bearer = match credential {
            Credential::Access(token) => token,
            Credential::Refresh(refresh_token) => {
                match renew(client, &oauth_host, refresh_token).await {
                    Ok(credentials) => {
                        tokio::task::spawn_blocking(move || {
                            // A failed write must not discard the bearer for this request.
                            let _ = persist(&path, &credentials);
                            credentials.access_token
                        })
                        .await
                        .map_err(|_| "refresh_persist_failed")?
                    }
                    Err(err) => {
                        last_err = Some(err);
                        continue;
                    }
                }
            }
        };
        resolved.push(ResolvedKimiAuth {
            bearer,
            root,
            usage_url,
        });
    }
    if resolved.is_empty() {
        Err(last_err.unwrap_or_else(|| "no_credentials".to_owned()))
    } else {
        Ok(resolved)
    }
}

/// Refreshes or reads Kimi CLI credentials strictly from one discovered `root`
/// without expanding sibling `.kimi-code` / `.kimi` directories.
pub(super) async fn access_token_in_root(
    client: &Client,
    root: &Path,
    force_refresh: bool,
) -> Result<ResolvedKimiAuth, String> {
    let _guard = refresh_lock().lock().await;
    let root = root.to_path_buf();
    let (root, path, credential, oauth_host, usage_url) = tokio::task::spawn_blocking(move || {
        let path = root.join("credentials").join("kimi-code.json");
        let bytes = fs::read(&path).map_err(|err| {
            if err.kind() == io::ErrorKind::NotFound {
                "no_credentials"
            } else {
                "credentials_read_failed"
            }
        })?;
        let mut value: Value =
            serde_json::from_slice(&bytes).map_err(|_| "credentials_corrupted")?;
        let credential = select_credential(&mut value, unix_time().as_secs_f64(), force_refresh)?;
        let (oauth_host, usage_url) = read_kimi_endpoints(&root);
        Ok::<_, &'static str>((root, path, credential, oauth_host, usage_url))
    })
    .await
    .map_err(|_| "credentials_read_failed")??;
    let bearer = match credential {
        Credential::Access(token) => token,
        Credential::Refresh(refresh_token) => {
            let credentials = renew(client, &oauth_host, refresh_token).await?;
            tokio::task::spawn_blocking(move || {
                let _ = persist(&path, &credentials);
                credentials.access_token
            })
            .await
            .map_err(|_| "refresh_persist_failed")?
        }
    };
    Ok(ResolvedKimiAuth {
        bearer,
        root,
        usage_url,
    })
}

enum Credential {
    Access(String),
    Refresh(String),
}

type DiscoveredCredential = (PathBuf, PathBuf, Credential, String, String);

fn find_all_credentials(
    roots: &[PathBuf],
    force_refresh: bool,
) -> Result<Vec<DiscoveredCredential>, &'static str> {
    let mut reason = "no_credentials";
    let mut found = Vec::new();
    let mut seen_users = std::collections::BTreeSet::new();
    let now = unix_time().as_secs_f64();
    for root in expanded_kimi_roots(roots) {
        let path = root.join("credentials").join("kimi-code.json");
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => {
                reason = "credentials_read_failed";
                continue;
            }
        };
        let Ok(mut value) = serde_json::from_slice(&bytes) else {
            reason = "credentials_corrupted";
            continue;
        };
        let dedup_key = take_text(&mut value, "access_token")
            .and_then(|t| {
                // Preserve access_token in `value` for select_credential below.
                value["access_token"] = Value::String(t.clone());
                extract_jwt_user_id(&t)
            })
            .map_or_else(
                || path.to_string_lossy().into_owned(),
                |uid| format!("uid:{uid}"),
            );
        match select_credential(&mut value, now, force_refresh) {
            Ok(credential) => {
                if seen_users.insert(dedup_key) {
                    let (oauth_host, usage_url) = read_kimi_endpoints(&root);
                    found.push((root, path, credential, oauth_host, usage_url));
                }
            }
            Err("no_credentials") => {}
            Err(error) => reason = error,
        }
    }
    if found.is_empty() {
        Err(reason)
    } else {
        Ok(found)
    }
}

#[cfg(test)]
fn find_credentials(
    roots: &[PathBuf],
    force_refresh: bool,
) -> Result<(PathBuf, PathBuf, Credential), &'static str> {
    let mut reason = "no_credentials";
    for root in expanded_kimi_roots(roots) {
        let path = root.join("credentials").join("kimi-code.json");
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => {
                reason = "credentials_read_failed";
                continue;
            }
        };
        let Ok(mut value) = serde_json::from_slice(&bytes) else {
            reason = "credentials_corrupted";
            continue;
        };
        match select_credential(&mut value, unix_time().as_secs_f64(), force_refresh) {
            Ok(credential) => return Ok((root, path, credential)),
            Err("no_credentials") => {}
            Err(error) => reason = error,
        }
    }
    Err(reason)
}

fn select_credential(
    value: &mut Value,
    now: f64,
    force_refresh: bool,
) -> Result<Credential, &'static str> {
    let access_opt = take_text(value, "access_token");
    // The CLI stores epoch seconds; fall back to JWT `exp` when `expires_at` is missing or zero.
    let expiry = seconds(&value["expires_at"])
        .filter(|e| *e != 0.0)
        .or_else(|| access_opt.as_deref().and_then(extract_jwt_exp));
    let expires_soon = force_refresh || expiry.is_some_and(|exp| exp <= now + REFRESH_MARGIN_SECS);
    let reason = match (access_opt, expires_soon) {
        (Some(token), false) => return Ok(Credential::Access(token)),
        (Some(_), true) => "credentials_expired",
        (None, _) => "no_credentials",
    };
    take_text(value, "refresh_token")
        .map(Credential::Refresh)
        .ok_or(reason)
}

async fn renew(
    client: &Client,
    primary_oauth_host: &str,
    refresh_token: String,
) -> Result<RenewedCredentials, String> {
    let mut hosts = vec![primary_oauth_host];
    if !primary_oauth_host.eq_ignore_ascii_case(FALLBACK_OAUTH_HOST) {
        hosts.push(FALLBACK_OAUTH_HOST);
    }
    let mut last_err = String::from("refresh_request_failed");
    for host in hosts {
        let token_url = format!("{}/api/oauth/token", host.trim_end_matches('/'));
        let resp = match client
            .post(&token_url)
            .timeout(HTTP_TIMEOUT)
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_token.as_str()),
                ("client_id", CLIENT_ID),
            ])
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                last_err = if err.is_timeout() {
                    "timeout"
                } else {
                    "refresh_request_failed"
                }
                .into();
                continue;
            }
        };
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            if status == 401 {
                return Err("credentials_expired".into());
            }
            if status == 400 {
                let body = resp.json::<Value>().await;
                if body.as_ref().is_err_and(reqwest::Error::is_timeout) {
                    return Err("timeout".into());
                }
                if body.is_ok_and(|body| body["error"] == "invalid_grant") {
                    return Err("credentials_expired".into());
                }
                return Err("refresh_http_400".into());
            }
            last_err = format!("refresh_http_{status}");
            if resp.status().is_client_error() {
                return Err(last_err);
            }
            continue;
        }
        let data = resp.json().await.map_err(|err| {
            if err.is_timeout() {
                "timeout"
            } else {
                "refresh_invalid_response"
            }
        })?;
        return normalize_renewal(data, refresh_token, unix_time().as_secs()).map_err(String::from);
    }
    Err(last_err)
}

#[derive(Serialize)]
struct RenewedCredentials {
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    scope: Cow<'static, str>,
    token_type: Cow<'static, str>,
    expires_in: u64,
}

fn normalize_renewal(
    mut value: Value,
    previous_refresh_token: String,
    now: u64,
) -> Result<RenewedCredentials, &'static str> {
    let access_token = take_text(&mut value, "access_token").ok_or("refresh_empty_token")?;
    let lifetime = &value["expires_in"];
    let expires_in = lifetime
        .as_u64()
        .or_else(|| lifetime.as_str()?.trim().parse().ok())
        .filter(|seconds| *seconds != 0)
        .unwrap_or(DEFAULT_LIFETIME_SECS);
    Ok(RenewedCredentials {
        access_token,
        refresh_token: take_text(&mut value, "refresh_token").unwrap_or(previous_refresh_token),
        expires_at: now.saturating_add(expires_in),
        scope: take_text(&mut value, "scope").map_or(Cow::Borrowed("kimi-code"), Cow::Owned),
        token_type: take_text(&mut value, "token_type").map_or(Cow::Borrowed("Bearer"), Cow::Owned),
        expires_in,
    })
}

fn take_text(value: &mut Value, key: &str) -> Option<String> {
    let Value::String(mut text) = value.get_mut(key)?.take() else {
        return None;
    };
    text.truncate(text.trim_end().len());
    let leading = text.len() - text.trim_start().len();
    if leading != 0 {
        drop(text.drain(..leading));
    }
    (!text.is_empty()).then_some(text)
}

fn seconds(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|seconds| seconds.is_finite())
}

fn unix_time() -> Duration {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
}

fn persist(path: &Path, credentials: &RenewedCredentials) -> io::Result<()> {
    let nonce = unix_time().as_nanos();
    let temp = path.with_extension(format!("json.{}.{nonce}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temp)?;
    let result = (|| {
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        serde_json::to_writer(&mut file, credentials).map_err(io::Error::other)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn distinguishes_missing_corrupt_and_expired_credentials() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let roots = [dir.path().to_owned()];
        let reason = || find_credentials(&roots, false).err();
        assert_eq!(reason(), Some("no_credentials"));
        let folder = dir.path().join("credentials");
        fs::create_dir(&folder)?;
        let path = folder.join("kimi-code.json");
        fs::write(&path, "{")?;
        assert_eq!(reason(), Some("credentials_corrupted"));
        fs::write(path, r#"{"access_token":"test","expires_at":1}"#)?;
        assert_eq!(reason(), Some("credentials_expired"));
        Ok(())
    }

    #[test]
    fn checks_expiry_in_seconds_with_a_refresh_margin() {
        let now = 1_000.0;
        let mut credentials = json!({
            "access_token": " access ",
            "refresh_token": " refresh ",
            "expires_at": "1030",
        });
        assert!(matches!(
            select_credential(&mut credentials.clone(), now, false),
            Ok(Credential::Refresh(token)) if token == "refresh"
        ));
        credentials["expires_at"] = json!(1030.5);
        assert!(matches!(
            select_credential(&mut credentials.clone(), now, false),
            Ok(Credential::Access(token)) if token == "access"
        ));
        assert!(matches!(
            select_credential(&mut credentials, now, true),
            Ok(Credential::Refresh(token)) if token == "refresh"
        ));
    }

    #[test]
    fn handles_access_only_and_refresh_only_credentials() {
        let now = 1_000.0;
        let mut unknown_expiry = json!({"access_token": "access", "expires_at": 0});
        let mut expired = json!({"access_token": "access", "expires_at": 999});
        let mut refresh_only = json!({"access_token": " \t", "refresh_token": "refresh"});
        assert!(matches!(
            select_credential(&mut unknown_expiry, now, false),
            Ok(Credential::Access(_))
        ));
        assert!(matches!(
            select_credential(&mut expired, now, false),
            Err("credentials_expired")
        ));
        assert!(matches!(
            select_credential(&mut refresh_only, now, false),
            Ok(Credential::Refresh(_))
        ));
    }

    #[test]
    fn extracts_jwt_user_id_and_exp() {
        let payload = URL_SAFE_NO_PAD.encode(r#"{"user_id":"uid_abc123","exp":1797183381}"#);
        let jwt = format!("hdr.{payload}.sig");
        assert_eq!(extract_jwt_user_id(&jwt).as_deref(), Some("uid_abc123"));
        assert_eq!(extract_jwt_exp(&jwt), Some(1_797_183_381.0));
    }

    #[test]
    fn retains_refresh_token_when_rotation_is_omitted() {
        let credentials = normalize_renewal(
            json!({"access_token": " replacement ", "refresh_token": " ", "expires_in": "600"}),
            "previous".into(),
            1_000,
        )
        .unwrap();
        assert_eq!(credentials.access_token, "replacement");
        assert_eq!(credentials.refresh_token, "previous");
        assert_eq!(credentials.expires_at, 1_600);
    }

    #[cfg(unix)]
    #[test]
    fn replaces_existing_credentials_with_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kimi-code.json");
        fs::write(&path, "{}").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let credentials = normalize_renewal(
            json!({"access_token": "replacement", "refresh_token": "rotated"}),
            "previous".into(),
            1_000,
        )
        .unwrap();
        persist(&path, &credentials).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(stored["refresh_token"], "rotated");
    }
}
