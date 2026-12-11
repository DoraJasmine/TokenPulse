use std::borrow::Cow;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

use super::HTTP_TIMEOUT;

const TOKEN_URL: &str = "https://auth.kimi.ai/api/oauth/token";
const CLIENT_ID: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";
const REFRESH_MARGIN_SECS: f64 = 30.0;
const DEFAULT_LIFETIME_SECS: u64 = 900;

/// Finds the first usable Kimi CLI credentials in root order and renews them if needed.
pub(super) async fn access_token(
    client: &Client,
    roots: &[PathBuf],
) -> Result<(String, PathBuf), &'static str> {
    let roots = roots.to_vec();
    let (root, path, credential) = tokio::task::spawn_blocking(move || find_credentials(roots))
        .await
        .map_err(|_| "credentials_read_failed")??;
    let token = match credential {
        Credential::Access(token) => token,
        Credential::Refresh(refresh_token) => {
            let credentials = renew(client, refresh_token).await?;
            tokio::task::spawn_blocking(move || {
                // A failed write must not discard the bearer for this request.
                let _ = persist(&path, &credentials);
                credentials.access_token
            })
            .await
            .map_err(|_| "refresh_persist_failed")?
        }
    };
    Ok((token, root))
}

enum Credential {
    Access(String),
    Refresh(String),
}

fn find_credentials(roots: Vec<PathBuf>) -> Result<(PathBuf, PathBuf, Credential), &'static str> {
    let mut reason = "no_credentials";
    for root in roots {
        let path = root.join("credentials").join("kimi-code.json");
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(mut value) = serde_json::from_slice(&bytes) else {
            continue;
        };
        match select_credential(&mut value, unix_time().as_secs_f64()) {
            Ok(credential) => return Ok((root, path, credential)),
            Err("no_credentials") => {}
            Err(error) => reason = error,
        }
    }
    Err(reason)
}

fn select_credential(value: &mut Value, now: f64) -> Result<Credential, &'static str> {
    // The CLI stores epoch seconds. Missing or zero expiry means it is unknown.
    let expires_soon = seconds(&value["expires_at"])
        .is_some_and(|expiry| expiry != 0.0 && expiry <= now + REFRESH_MARGIN_SECS);
    let reason = match (take_text(value, "access_token"), expires_soon) {
        (Some(token), false) => return Ok(Credential::Access(token)),
        (Some(_), true) => "credentials_expired",
        (None, _) => "no_credentials",
    };
    take_text(value, "refresh_token")
        .map(Credential::Refresh)
        .ok_or(reason)
}

async fn renew(client: &Client, refresh_token: String) -> Result<RenewedCredentials, &'static str> {
    let response = client
        .post(TOKEN_URL)
        .timeout(HTTP_TIMEOUT)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token.as_str()),
            ("client_id", CLIENT_ID),
        ])
        .send()
        .await
        .map_err(|_| "refresh_request_failed")?;
    if !response.status().is_success() {
        return Err("refresh_http_error");
    }
    let data = response
        .json()
        .await
        .map_err(|_| "refresh_invalid_response")?;
    normalize_renewal(data, refresh_token, unix_time().as_secs())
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
    fn checks_expiry_in_seconds_with_a_refresh_margin() {
        let now = 1_000.0;
        let mut credentials = json!({
            "access_token": " access ",
            "refresh_token": " refresh ",
            "expires_at": "1030",
        });
        assert!(matches!(
            select_credential(&mut credentials.clone(), now),
            Ok(Credential::Refresh(token)) if token == "refresh"
        ));
        credentials["expires_at"] = json!(1030.5);
        assert!(matches!(
            select_credential(&mut credentials, now),
            Ok(Credential::Access(token)) if token == "access"
        ));
    }

    #[test]
    fn handles_access_only_and_refresh_only_credentials() {
        let now = 1_000.0;
        let mut unknown_expiry = json!({"access_token": "access", "expires_at": 0});
        let mut expired = json!({"access_token": "access", "expires_at": 999});
        let mut refresh_only = json!({"access_token": " \t", "refresh_token": "refresh"});
        assert!(matches!(
            select_credential(&mut unknown_expiry, now),
            Ok(Credential::Access(_))
        ));
        assert!(matches!(
            select_credential(&mut expired, now),
            Err("credentials_expired")
        ));
        assert!(matches!(
            select_credential(&mut refresh_only, now),
            Ok(Credential::Refresh(_))
        ));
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
