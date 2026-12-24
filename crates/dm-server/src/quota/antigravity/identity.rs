//! Read-only CLI metadata. Raw credentials and log lines never leave this module.
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Datelike, Local, NaiveDateTime, TimeZone, Utc};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) const FORCE_FILE: &str = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";
const MAX_TOKEN: u64 = 1024 * 1024;
const BLOCK: u64 = 64 * 1024;

pub(super) fn account_hash(key: &str) -> Option<&str> {
    let hash = key.strip_prefix("antigravity:")?;
    (hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_hexdigit())).then_some(hash)
}

pub(super) fn account_key(email: &str) -> Option<String> {
    let email = email.trim().to_ascii_lowercase();
    let (user, domain) = email.split_once('@')?;
    if user.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || email.contains(char::is_whitespace)
    {
        return None;
    }
    let digest = hex::encode(Sha256::digest(email.as_bytes()));
    Some(format!("antigravity:{digest:.16}"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Credential {
    Access,
    Refresh,
    Expired,
    Broken,
    Missing,
}

struct Token {
    key: Option<String>,
    state: Credential,
}

fn jwt_key(jwt: &str) -> Option<String> {
    let mut fields = jwt.split('.');
    let _header = fields.next()?;
    let payload = fields.next()?;
    fields.next()?;
    if fields.next().is_some() {
        return None;
    }
    let raw = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: Value = serde_json::from_slice(&raw).ok()?;
    account_key(claims["email"].as_str()?)
}

fn parse_token(root: &Value, now: i64) -> Token {
    let key = root["id_token_email"]
        .as_str()
        .and_then(account_key)
        .or_else(|| root["id_token"].as_str().and_then(jwt_key))
        .or_else(|| root.pointer("/token/id_token")?.as_str().and_then(jwt_key));
    let token = root.get("token").filter(|v| v.is_object()).unwrap_or(root);
    let present = |name: &str| token[name].as_str().is_some_and(|s| !s.trim().is_empty());
    let expiry = token
        .get("expiry")
        .or_else(|| token.get("expires_at"))
        .and_then(|v| {
            v.as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.timestamp())
                .or_else(|| {
                    v.as_i64()
                        .map(|t| if t > 100_000_000_000 { t / 1000 } else { t })
                })
        });
    let state = if present("access_token") && expiry.is_some_and(|t| t > now + 10) {
        Credential::Access
    } else if present("refresh_token") {
        Credential::Refresh
    } else if present("access_token") && expiry.is_some() {
        Credential::Expired
    } else {
        Credential::Broken
    };
    Token { key, state }
}

fn read_token_file(path: &Path) -> Token {
    let broken = Token {
        key: None,
        state: Credential::Broken,
    };
    let meta = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Token {
                key: None,
                state: Credential::Missing,
            };
        }
        Err(_) => return broken,
    };
    if !meta.is_file() || meta.len() > MAX_TOKEN {
        return broken;
    }
    let read = || {
        let file = File::open(path).ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut buf = Vec::new();
        file.take(MAX_TOKEN + 1).read_to_end(&mut buf).ok()?;
        if u64::try_from(buf.len()).is_ok_and(|n| n > MAX_TOKEN) {
            return None;
        }
        let root = serde_json::from_slice(&buf).ok()?;
        Some(parse_token(&root, Utc::now().timestamp()))
    };
    read().unwrap_or(broken)
}

fn read_token(dir: &Path) -> Token {
    let unified = read_token_file(&dir.join("antigravity-oauth-token-unified"));
    if unified.key.is_some() && matches!(unified.state, Credential::Access | Credential::Refresh) {
        return unified;
    }
    let legacy = read_token_file(&dir.join("antigravity-oauth-token"));
    if legacy.key.is_some() && matches!(legacy.state, Credential::Access | Credential::Refresh) {
        return legacy;
    }
    if matches!(unified.state, Credential::Missing) {
        legacy
    } else {
        unified
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Storage {
    File,
    Keyring,
    Unknown,
}

struct Observation {
    key: String,
    storage: Storage,
    time: i64,
}

fn local_time(raw: &str, format: &str) -> Option<i64> {
    let dt = NaiveDateTime::parse_from_str(raw, format).ok()?;
    Some(
        Local
            .from_local_datetime(&dt)
            .earliest()?
            .timestamp_micros(),
    )
}

fn filename_time(name: &str) -> Option<i64> {
    let digits: String = name.chars().filter(char::is_ascii_digit).take(14).collect();
    local_time(&digits, "%Y%m%d%H%M%S")
}

fn event_time(prefix: &str, fallback: i64) -> Option<i64> {
    let mut words = prefix.trim_start_matches('[').split_whitespace();
    let date = words.next()?.trim_end_matches(']');
    if let Ok(t) = DateTime::parse_from_rfc3339(date) {
        return Some(t.timestamp_micros());
    }
    let clock = words.next()?.trim_end_matches(']');
    if date.len() == 5 && date.starts_with(['I', 'W', 'E', 'F']) {
        let year = Local.timestamp_micros(fallback).single()?.year();
        return local_time(
            &format!("{year}{} {clock}", date.get(1..)?),
            "%Y%m%d %H:%M:%S%.f",
        );
    }
    local_time(
        &format!("{} {clock}", date.replace('/', "-")),
        "%Y-%m-%d %H:%M:%S%.f",
    )
}

fn is_file_storage_line(lower: &str) -> bool {
    lower.contains("file token storage")
        || lower.contains("file-based token")
        || lower.contains("file storage")
        || lower.contains("antigravity-oauth-token")
        || lower.contains("force_file_token_storage=1")
}

fn log_block(bytes: &[u8], fallback: i64, initial_storage: Storage) -> Option<Observation> {
    let mut latest = None;
    let mut storage = initial_storage;
    for line in String::from_utf8_lossy(bytes).lines() {
        let lower = line.to_ascii_lowercase();
        if is_file_storage_line(&lower) {
            storage = Storage::File;
        } else if (lower.contains("keyring") || lower.contains("keychain"))
            && storage == Storage::Unknown
        {
            // Go's `keyringAuth` / `ChainedAuth` wraps file-based storage too,
            // so never let wrapper logs override an earlier file-storage declaration.
            storage = Storage::Keyring;
        }
        let Some((prefix, msg)) = line.split_once("server_oauth.go:") else {
            continue;
        };
        let Some((_, value)) = msg.split_once("applyAuthResult: email=") else {
            continue;
        };
        let Some(key) = value
            .split_whitespace()
            .next()
            .and_then(|s| account_key(s.trim_matches(['"', '\'', ',', ';'])))
        else {
            continue;
        };
        let time = event_time(prefix, fallback).unwrap_or(fallback);
        if latest.as_ref().is_none_or(|o: &Observation| time >= o.time) {
            latest = Some(Observation { key, storage, time });
        }
    }
    latest
}

fn read_log(path: &Path, fallback: i64) -> Option<Observation> {
    let mut file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let start = meta.len().saturating_sub(BLOCK);
    let mut header_storage = Storage::Unknown;
    if start > 0 {
        let mut head = Vec::new();
        (&mut file).take(16 * 1024).read_to_end(&mut head).ok()?;
        let head_lower = String::from_utf8_lossy(&head).to_ascii_lowercase();
        if is_file_storage_line(&head_lower) {
            header_storage = Storage::File;
        }
    }
    for offset in [start, 0] {
        file.seek(SeekFrom::Start(offset)).ok()?;
        let mut buf = Vec::new();
        (&mut file).take(BLOCK).read_to_end(&mut buf).ok()?;
        let initial = if offset > 0 {
            header_storage
        } else {
            Storage::Unknown
        };
        if let Some(obs) = log_block(&buf, fallback, initial) {
            return Some(obs);
        }
        if offset == 0 {
            break;
        }
    }
    None
}

fn latest_log(dir: &Path, prefix: &str) -> Option<Observation> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir.join("log")).ok()?.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with(prefix)
            || !Path::new(name)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("log"))
            || !entry.file_type().is_ok_and(|t| t.is_file())
        {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let mtime = DateTime::<Utc>::from(modified).timestamp_micros();
        files.push((filename_time(name).unwrap_or(mtime), mtime, entry.path()));
    }
    files.sort_unstable_by(|a, b| b.cmp(a));
    files
        .into_iter()
        .take(6)
        .filter_map(|(t, m, path)| Some((read_log(&path, t)?, t, m)))
        .max_by_key(|(obs, t, m)| (obs.time, *t, *m))
        .map(|(obs, _, _)| obs)
}

#[derive(Clone, PartialEq, Eq)]
pub(in crate::quota) struct Context {
    pub home: PathBuf,
    pub account: String,
    pub fingerprint: String,
    pub file_mode: bool,
    pub can_authenticate: bool,
    pub can_read_usage: bool,
}

impl Context {
    pub(super) fn sandbox_slug(&self) -> Option<String> {
        dm_core::kettu_slug_from_path(&self.home.to_string_lossy()).map(str::to_owned)
    }

    pub fn for_home(home: &Path, data: &Path) -> Self {
        let forced = std::env::var_os(FORCE_FILE).as_deref() == Some(std::ffi::OsStr::new("1"));
        Self::resolve(home.to_path_buf(), super::cli_key(data), forced)
    }

    /// Derive the user/sandbox `HOME` from a discovered Antigravity root
    /// (e.g. `<home>/.gemini/antigravity-cli` -> `<home>`).
    pub fn home_from_root(root: &Path) -> Option<PathBuf> {
        if root.to_string_lossy().starts_with(r"\\") {
            return None;
        }
        let name = root.file_name()?.to_str()?;
        if name.eq_ignore_ascii_case("antigravity-cli") || name.eq_ignore_ascii_case("antigravity")
        {
            let parent = root.parent()?;
            if parent
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case(".gemini"))
            {
                return parent.parent().map(Path::to_path_buf);
            }
        } else if name.eq_ignore_ascii_case(".gemini") {
            return root.parent().map(Path::to_path_buf);
        }
        None
    }

    /// Return candidate CLI contexts from the default home plus any discovered sandbox roots.
    pub fn candidates(data: &Path, roots: &[PathBuf]) -> Vec<Self> {
        let mut homes = Vec::new();
        if let Some(home) = dirs::home_dir() {
            homes.push(home);
        }
        for root in roots {
            if let Some(home) = Self::home_from_root(root)
                && !homes.contains(&home)
            {
                homes.push(home);
            }
        }
        let device = super::cli_key(data);
        let forced = std::env::var_os(FORCE_FILE).as_deref() == Some(std::ffi::OsStr::new("1"));
        homes
            .into_iter()
            .map(|home| Self::resolve(home, device.clone(), forced))
            .collect()
    }

    fn resolve(home: PathBuf, device: String, forced: bool) -> Self {
        let dir = home.join(".gemini/antigravity-cli");
        let token = read_token(&dir);
        let cli = latest_log(&dir, "cli-");
        let acp = latest_log(&dir, "acp-");
        // An ACP run using file storage must never hide a conflicting default CLI login.
        let observed_default = cli.as_ref().or(acp.as_ref());
        let usable = matches!(token.state, Credential::Access | Credential::Refresh);
        let conflict = observed_default.is_some_and(|o| token.key.as_ref() != Some(&o.key));
        let keyring = observed_default.is_some_and(|o| o.storage == Storage::Keyring);
        let file_mode = forced || (usable && !conflict && !keyring);
        let probe_identity = token
            .key
            .as_ref()
            .filter(|_| file_mode && usable && !conflict);
        let can_authenticate = probe_identity.is_some();
        let fallback_account =
            if let Some(slug) = dm_core::kettu_slug_from_path(&home.to_string_lossy()) {
                let mut h = Sha256::new();
                h.update(device.as_bytes());
                h.update(b":kettu:");
                h.update(slug.as_bytes());
                let digest = hex::encode(h.finalize());
                format!("{}:{digest:.16}", super::AGY_CLI_ACCOUNT_KEY)
            } else {
                device.clone()
            };
        let account = probe_identity.cloned().unwrap_or(fallback_account);
        let can_read_usage = usable && file_mode || (!file_mode && observed_default.is_some());
        let mut hash = Sha256::new();
        hash.update(dir.as_os_str().as_encoded_bytes());
        hash.update(device);
        hash.update([
            u8::from(file_mode),
            u8::from(can_authenticate),
            u8::from(usable),
        ]);
        hash.update(token.key.as_deref().unwrap_or_default());
        if !can_authenticate {
            hash.update(observed_default.map_or("", |o| o.key.as_str()));
        }
        Self {
            home,
            account,
            fingerprint: hex::encode(hash.finalize()),
            file_mode,
            can_authenticate,
            can_read_usage,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_skips_authenticate_when_token_and_cli_log_conflict() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().join(".gemini/antigravity-cli");
        let log_dir = dir.join("log");
        fs::create_dir_all(&log_dir).expect("log dir");
        fs::write(
            dir.join("antigravity-oauth-token"),
            r#"{"id_token_email":"ultra@example.com","refresh_token":"tok"}"#,
        )
        .expect("token file");
        fs::write(
            log_dir.join("cli-20261215-163046.log"),
            "2026-12-15 16:30:46 server_oauth.go:42 applyAuthResult: email=pro@example.com\n",
        )
        .expect("cli log");

        let ctx = Context::resolve(
            tmp.path().to_path_buf(),
            "antigravity:cli:0123456789abcdef".into(),
            false,
        );
        assert!(!ctx.can_authenticate);
        assert_eq!(ctx.account, "antigravity:cli:0123456789abcdef");
    }

    #[test]
    fn resolve_allows_authenticate_when_token_matches_log() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().join(".gemini/antigravity-cli");
        let log_dir = dir.join("log");
        fs::create_dir_all(&log_dir).expect("log dir");
        fs::write(
            dir.join("antigravity-oauth-token"),
            r#"{"id_token_email":"ultra@example.com","refresh_token":"tok"}"#,
        )
        .expect("token file");
        fs::write(
            log_dir.join("acp-20261215-163046.log"),
            "2026-12-15 16:30:46 server_oauth.go:42 applyAuthResult: email=ultra@example.com\n",
        )
        .expect("acp log");

        let expected = account_key("ultra@example.com").expect("account key");
        let ctx = Context::resolve(
            tmp.path().to_path_buf(),
            "antigravity:cli:0123456789abcdef".into(),
            false,
        );
        assert!(ctx.can_authenticate);
        assert!(ctx.file_mode);
        assert_eq!(ctx.account, expected);
    }

    #[test]
    fn resolve_forbids_authenticate_without_credentials() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ctx = Context::resolve(
            tmp.path().to_path_buf(),
            "antigravity:cli:0123456789abcdef".into(),
            false,
        );
        assert!(!ctx.can_authenticate);
        assert!(!ctx.can_read_usage);
    }

    #[test]
    fn resolve_preserves_file_storage_across_keyring_wrapper_and_unified_token() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().join(".gemini/antigravity-cli");
        let log_dir = dir.join("log");
        fs::create_dir_all(&log_dir).expect("log dir");
        fs::write(
            dir.join("antigravity-oauth-token"),
            r#"{"id_token_email":"old@example.com","refresh_token":"old"}"#,
        )
        .expect("legacy token file");
        fs::write(
            dir.join("antigravity-oauth-token-unified"),
            r#"{"token":{"refresh_token":"new"},"unified":true,"id_token_email":"ultra@example.com"}"#,
        )
        .expect("unified token file");
        fs::write(
            log_dir.join("cli-20261215_201635.log"),
            concat!(
                "I1215 20:16:35.848515 255 composite_token_storage.go:149] Using file-based token storage because WSL environment detected\n",
                "I1215 20:16:35.848632 255 keyring.go:51] keyringAuth: loaded unified token (scopeSet=consumer), expired=false\n",
                "I1215 20:16:35.848665 1 auth.go:187] ChainedAuth: authenticated via keyring (effective: keyring)\n",
                "I1215 20:16:35.848681 1 server_oauth.go:322] applyAuthResult: email=ultra@example.com, authMethod=consumer, quotaProject=\n"
            ),
        )
        .expect("cli log");

        let expected = account_key("ultra@example.com").expect("account key");
        let ctx = Context::resolve(
            tmp.path().to_path_buf(),
            "antigravity:cli:0123456789abcdef".into(),
            false,
        );
        assert!(ctx.file_mode);
        assert!(ctx.can_authenticate);
        assert!(ctx.can_read_usage);
        assert_eq!(ctx.account, expected);
    }

    #[test]
    fn resolve_keeps_keyring_only_when_no_file_storage_line_precedes_it() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().join(".gemini/antigravity-cli");
        let log_dir = dir.join("log");
        fs::create_dir_all(&log_dir).expect("log dir");
        fs::write(
            dir.join("antigravity-oauth-token"),
            r#"{"id_token_email":"pro@example.com","refresh_token":"tok"}"#,
        )
        .expect("token file");
        fs::write(
            log_dir.join("cli-20261215_200409.log"),
            concat!(
                "I1215 20:04:09.873804 301 keyring.go:51] keyringAuth: loaded unified token (scopeSet=consumer), expired=false\n",
                "I1215 20:04:09.873804 1 auth.go:187] ChainedAuth: authenticated via keyring (effective: keyring)\n",
                "I1215 20:04:09.873804 1 server_oauth.go:322] applyAuthResult: email=pro@example.com, authMethod=consumer, quotaProject=\n"
            ),
        )
        .expect("cli log");

        let ctx = Context::resolve(
            tmp.path().to_path_buf(),
            "antigravity:cli:0123456789abcdef".into(),
            false,
        );
        assert!(!ctx.file_mode);
        assert!(!ctx.can_authenticate);
        assert!(ctx.can_read_usage);
        assert_eq!(ctx.account, "antigravity:cli:0123456789abcdef");
    }

    #[test]
    fn home_from_root_extracts_kettu_sandbox_home() {
        let root = Path::new("/home/user/.kettu/agents/antigravity~agent/.gemini/antigravity-cli");
        assert_eq!(
            Context::home_from_root(root).as_deref(),
            Some(Path::new("/home/user/.kettu/agents/antigravity~agent"))
        );
        let unc = Path::new(r"\\wsl.localhost\Ubuntu\home\user\.gemini\antigravity-cli");
        assert_eq!(Context::home_from_root(unc), None);
    }

    #[test]
    fn keyring_only_kettu_sandboxes_get_distinct_fallback_accounts() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_a = tmp.path().join(".kettu/agents/antigravity~agent");
        let home_b = tmp.path().join(".kettu/agents/antigravity2");
        for home in [&home_a, &home_b] {
            let log_dir = home.join(".gemini/antigravity-cli/log");
            fs::create_dir_all(&log_dir).expect("log dir");
            fs::write(
                log_dir.join("cli-20261215_200409.log"),
                concat!(
                    "I1215 20:04:09.873804 301 keyring.go:51] keyringAuth: loaded unified token (scopeSet=consumer), expired=false\n",
                    "I1215 20:04:09.873804 1 auth.go:187] ChainedAuth: authenticated via keyring (effective: keyring)\n",
                    "I1215 20:04:09.873804 1 server_oauth.go:322] applyAuthResult: email=pro@example.com, authMethod=consumer, quotaProject=\n"
                ),
            )
            .expect("cli log");
        }
        let device = "antigravity:cli:0123456789abcdef".to_owned();
        let ctx_a = Context::resolve(home_a, device.clone(), false);
        let ctx_b = Context::resolve(home_b, device.clone(), false);
        assert_eq!(ctx_a.sandbox_slug().as_deref(), Some("antigravity~agent"));
        assert_eq!(ctx_b.sandbox_slug().as_deref(), Some("antigravity2"));
        assert_ne!(ctx_a.account, device);
        assert_ne!(ctx_b.account, device);
        assert_ne!(ctx_a.account, ctx_b.account);
        assert!(ctx_a.account.starts_with("antigravity:cli:"));
        assert!(ctx_b.account.starts_with("antigravity:cli:"));
    }
}
