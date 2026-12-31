//! Unified application settings persisted in `<data_dir>/app-settings.json`.
//!
//! Secrets (API keys, `WebDAV` passwords, workspace encryption passphrases, session tokens)
//! are stored locally and NEVER echoed back in HTTP GET responses.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const FILENAME: &str = "app-settings.json";
const LEGACY_UI_FILENAME: &str = "ui-settings.json";

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncPrivacySettings {
    pub preset: String,
    pub share_usage: bool,
    pub share_request_details: bool,
    pub workspace_mode: String,
    pub share_tool_paths: bool,
    pub share_quotas: bool,
    pub share_config_manifest: bool,
    pub advertise_session_node: bool,
}

impl Default for SyncPrivacySettings {
    fn default() -> Self {
        Self {
            preset: "standard".to_owned(),
            share_usage: true,
            share_request_details: true,
            workspace_mode: "auto".to_owned(),
            share_tool_paths: true,
            share_quotas: true,
            share_config_manifest: false,
            advertise_session_node: false,
        }
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LocalSyncBackend {
    pub path: String,
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WebDavSyncBackend {
    pub url: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SshSyncBackend {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub remote_path: String,
    pub identity_file: String,
}

impl Default for SshSyncBackend {
    fn default() -> Self {
        Self {
            host: String::new(),
            port: 22,
            user: String::new(),
            remote_path: "~/ai-usage-monitor".to_owned(),
            identity_file: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionNodeSettings {
    pub enabled: bool,
    pub allow_remote_read: bool,
    pub bind_host: String,
    pub port: u16,
    pub advertise_url: String,
    pub token: String,
}

impl Default for SessionNodeSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            allow_remote_read: false,
            bind_host: "127.0.0.1".to_owned(),
            port: 0,
            advertise_url: String::new(),
            token: String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SshTunnelConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity_file: String,
    pub remote_port: u16,
}

impl Default for SshTunnelConfig {
    fn default() -> Self {
        Self {
            host: String::new(),
            port: 22,
            user: String::new(),
            identity_file: String::new(),
            remote_port: 3849,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionPeerEntry {
    pub device: String,
    pub base_url: String,
    pub token: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_tunnel: Option<SshTunnelConfig>,
    /// Saved SSH connection metadata for one-click remote service upgrades (both tunnel and direct modes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_target: Option<SshTunnelConfig>,
}

impl Default for SessionPeerEntry {
    fn default() -> Self {
        Self {
            device: String::new(),
            base_url: String::new(),
            token: String::new(),
            enabled: true,
            ssh_tunnel: None,
            ssh_target: None,
        }
    }
}

impl SessionPeerEntry {
    #[must_use]
    pub fn effective_ssh_target(&self) -> Option<&SshTunnelConfig> {
        self.ssh_target.as_ref().or(self.ssh_tunnel.as_ref())
    }
}

fn default_remote_poll_interval_sec() -> u64 {
    15
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncSettings {
    pub enabled: bool,
    pub backend: String,
    pub device_name: String,
    pub sync_interval_sec: u64,
    #[serde(default = "default_remote_poll_interval_sec")]
    pub remote_poll_interval_sec: u64,
    pub workspace_secret: String,
    pub privacy: SyncPrivacySettings,
    pub local: LocalSyncBackend,
    pub webdav: WebDavSyncBackend,
    pub ssh: SshSyncBackend,
    pub session_node: SessionNodeSettings,
    pub session_peers: Vec<SessionPeerEntry>,
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            backend: "local".to_owned(),
            device_name: default_device_name(),
            sync_interval_sec: 300,
            remote_poll_interval_sec: default_remote_poll_interval_sec(),
            workspace_secret: String::new(),
            privacy: SyncPrivacySettings::default(),
            local: LocalSyncBackend::default(),
            webdav: WebDavSyncBackend::default(),
            ssh: SshSyncBackend::default(),
            session_node: SessionNodeSettings::default(),
            session_peers: Vec::new(),
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AliyunQuotaSettings {
    pub label: String,
    pub access_key_id: String,
    pub access_key_secret: String,
}

impl AliyunQuotaSettings {
    #[must_use]
    pub fn is_configured(&self) -> bool {
        !self.access_key_id.trim().is_empty() && !self.access_key_secret.trim().is_empty()
    }

    #[must_use]
    pub fn access_key_id_masked(&self) -> String {
        mask_access_key_id(&self.access_key_id)
    }

    #[must_use]
    pub fn redacted_json(&self) -> Value {
        json!({
            "configured": self.is_configured(),
            "label": self.label,
            "accessKeyIdMasked": self.access_key_id_masked(),
            "hasAccessKeySecret": !self.access_key_secret.trim().is_empty(),
        })
    }
}

impl std::fmt::Debug for AliyunQuotaSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AliyunQuotaSettings")
            .field("label", &self.label)
            .field("configured", &self.is_configured())
            .field("access_key_id_masked", &self.access_key_id_masked())
            .field("has_secret", &!self.access_key_secret.is_empty())
            .finish_non_exhaustive()
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AliyunQuotaPatch {
    pub label: Option<String>,
    pub access_key_id: Option<String>,
    pub access_key_secret: Option<String>,
}

impl std::fmt::Debug for AliyunQuotaPatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AliyunQuotaPatch")
            .field("label", &self.label)
            .field(
                "access_key_id",
                &self.access_key_id.as_deref().map(mask_access_key_id),
            )
            .field(
                "access_key_secret",
                &self.access_key_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

fn mask_access_key_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "*".repeat(chars.len());
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}****{tail}")
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiQuotaAccount {
    pub label: String,
    pub api_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiQuotaAccountPatch {
    account_key: String,
    label: String,
    api_key: Option<String>,
}

fn valid_quota_account_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key.as_bytes()[0].is_ascii_alphanumeric()
        && key != "default"
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CcSwitchSettings {
    pub enabled: bool,
    pub db_path: String,
    pub interval_sec: u64,
    pub include_local: bool,
    pub allow_coexist: bool,
}

impl Default for CcSwitchSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            db_path: String::new(),
            interval_sec: 300,
            include_local: false,
            allow_coexist: true,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub currency: String,
    pub scan_interval_sec: u64,
    pub include_wsl: Option<bool>,
    pub wsl_distros: Vec<String>,
    #[serde(default = "default_true")]
    pub skip_synced_distros: bool,
    pub hidden_devices: Vec<String>,
    pub hidden_tools: Vec<String>,
    pub hidden_quota_cards: Vec<String>,
    pub hidden_historical_quota_cards: Vec<String>,
    /// Providers whose quota cards are not displayed. Sampling, storage and
    /// peer sharing keep running for them.
    pub hidden_quota_tools: Vec<String>,
    pub workspace_aliases: BTreeMap<String, String>,
    pub kimi_api_key: String,
    pub kimi_quota_accounts: BTreeMap<String, KimiQuotaAccount>,
    pub aliyun_quota: AliyunQuotaSettings,
    pub codex_quota_oauth: bool,
    pub enable_agy_cli_quota: bool,
    pub sync: SyncSettings,
    pub ccswitch: CcSwitchSettings,
}

fn sanitize_string_list(items: &[String]) -> Vec<String> {
    let mut out: Vec<String> = items
        .iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    out.sort();
    out.dedup();
    out
}

fn sanitize_hidden_devices(ids: &[String]) -> Vec<String> {
    let mut ids: Vec<_> = ids
        .iter()
        .map(|id| id.trim())
        .filter(|id| !matches!(*id, "" | "local" | "all"))
        .map(str::to_owned)
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            currency: "CNY".to_owned(),
            scan_interval_sec: 300,
            include_wsl: None,
            wsl_distros: Vec::new(),
            skip_synced_distros: true,
            hidden_devices: Vec::new(),
            hidden_tools: Vec::new(),
            hidden_quota_cards: Vec::new(),
            hidden_historical_quota_cards: Vec::new(),
            hidden_quota_tools: Vec::new(),
            workspace_aliases: BTreeMap::new(),
            kimi_api_key: String::new(),
            kimi_quota_accounts: BTreeMap::new(),
            aliyun_quota: AliyunQuotaSettings::default(),
            codex_quota_oauth: false,
            enable_agy_cli_quota: false,
            sync: SyncSettings::default(),
            ccswitch: CcSwitchSettings::default(),
        }
    }
}

impl std::fmt::Debug for AppSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppSettings")
            .field("currency", &self.currency)
            .field("scan_interval_sec", &self.scan_interval_sec)
            .field("include_wsl", &self.include_wsl)
            .field("skip_synced_distros", &self.skip_synced_distros)
            .field("has_kimi_api_key", &!self.kimi_api_key.is_empty())
            .field("kimi_quota_account_count", &self.kimi_quota_accounts.len())
            .field("has_aliyun_quota", &self.aliyun_quota.is_configured())
            .field("codex_quota_oauth", &self.codex_quota_oauth)
            .field("enable_agy_cli_quota", &self.enable_agy_cli_quota)
            .field("sync_enabled", &self.sync.enabled)
            .field("session_node_enabled", &self.sync.session_node.enabled)
            .field("session_peer_count", &self.sync.session_peers.len())
            .finish_non_exhaustive()
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettingsPatch {
    pub currency: Option<String>,
    pub scan_interval_sec: Option<u64>,
    pub include_wsl: Option<bool>,
    pub wsl_distros: Option<Vec<String>>,
    pub skip_synced_distros: Option<bool>,
    pub hidden_tools: Option<Vec<String>>,
    pub hidden_quota_cards: Option<Vec<String>>,
    pub hidden_historical_quota_cards: Option<Vec<String>>,
    pub hidden_quota_tools: Option<Vec<String>>,
    pub workspace_aliases: Option<BTreeMap<String, String>>,
    pub kimi_api_key: Option<String>,
    pub clear_kimi_api_key: Option<bool>,
    pub kimi_quota_account: Option<KimiQuotaAccountPatch>,
    pub remove_kimi_quota_account: Option<String>,
    pub aliyun_quota: Option<AliyunQuotaPatch>,
    pub clear_aliyun_quota: Option<bool>,
    pub codex_quota_oauth: Option<bool>,
    pub enable_agy_cli_quota: Option<bool>,
}

impl std::fmt::Debug for AppSettingsPatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppSettingsPatch")
            .field("currency", &self.currency)
            .field("scan_interval_sec", &self.scan_interval_sec)
            .field("include_wsl", &self.include_wsl)
            .field("skip_synced_distros", &self.skip_synced_distros)
            .field(
                "kimi_api_key",
                &self.kimi_api_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("clear_kimi_api_key", &self.clear_kimi_api_key)
            .field("aliyun_quota", &self.aliyun_quota)
            .field("clear_aliyun_quota", &self.clear_aliyun_quota)
            .field("codex_quota_oauth", &self.codex_quota_oauth)
            .field("enable_agy_cli_quota", &self.enable_agy_cli_quota)
            .finish_non_exhaustive()
    }
}

impl AppSettingsPatch {
    pub fn has_valid_quota_account(&self) -> bool {
        self.kimi_quota_account
            .as_ref()
            .is_none_or(|account| valid_quota_account_key(&account.account_key))
            && self
                .remove_kimi_quota_account
                .as_deref()
                .is_none_or(valid_quota_account_key)
    }
}

impl AppSettings {
    pub fn load_from_dir(data_dir: &Path) -> Result<Self> {
        let path = data_dir.join(FILENAME);
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str::<Self>(text.trim_start_matches('\u{feff}'))
                .map(|s| s.sanitized())
                .with_context(|| format!("invalid app settings file {}", path.display())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                // Transparent one-time migration from legacy ui-settings.json.
                let legacy_path = data_dir.join(LEGACY_UI_FILENAME);
                if let Ok(text) = std::fs::read_to_string(&legacy_path) {
                    if let Ok(legacy) =
                        serde_json::from_str::<LegacyUiFile>(text.trim_start_matches('\u{feff}'))
                    {
                        return Ok(Self {
                            hidden_tools: legacy.hidden_tools,
                            workspace_aliases: legacy.workspace_aliases,
                            ..Self::default()
                        }
                        .sanitized());
                    }
                }
                Ok(Self::default())
            }
            Err(error) => Err(error).with_context(|| format!("could not read {}", path.display())),
        }
    }

    /// Serialize read-modify-write across all settings endpoints.
    pub(super) fn update_in_dir(
        data_dir: &Path,
        update: impl FnOnce(&mut Self) -> Result<()>,
    ) -> Result<Self> {
        static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = WRITES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut app = Self::load_from_dir(data_dir)?;
        update(&mut app)?;
        let app = app.sanitized();
        std::fs::create_dir_all(data_dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(data_dir)?;
        serde_json::to_writer_pretty(temp.as_file_mut(), &app)?;
        temp.persist(data_dir.join(FILENAME))?;
        Ok(app)
    }

    pub fn apply_patch(&mut self, patch: AppSettingsPatch) {
        if let Some(currency) = patch.currency {
            self.currency = currency;
        }
        if let Some(sec) = patch.scan_interval_sec {
            self.scan_interval_sec = sec;
        }
        if let Some(include_wsl) = patch.include_wsl {
            self.include_wsl = Some(include_wsl);
        }
        if let Some(distros) = patch.wsl_distros {
            self.wsl_distros = distros;
        }
        if let Some(skip_synced) = patch.skip_synced_distros {
            self.skip_synced_distros = skip_synced;
        }
        if let Some(hidden) = patch.hidden_tools {
            self.hidden_tools = hidden;
        }
        if let Some(cards) = patch.hidden_quota_cards {
            self.hidden_quota_cards = cards;
        }
        if let Some(cards) = patch.hidden_historical_quota_cards {
            self.hidden_historical_quota_cards = cards;
        }
        if let Some(tools) = patch.hidden_quota_tools {
            self.hidden_quota_tools = tools;
        }
        if let Some(aliases) = patch.workspace_aliases {
            self.workspace_aliases = aliases;
        }
        if patch.clear_kimi_api_key == Some(true) {
            self.kimi_api_key.clear();
        } else if let Some(key) = patch.kimi_api_key {
            let trimmed = key.trim();
            if !trimmed.is_empty() {
                trimmed.clone_into(&mut self.kimi_api_key);
            }
        }
        if let Some(key) = patch.remove_kimi_quota_account {
            self.kimi_quota_accounts.remove(&key);
        }
        if let Some(account) = patch.kimi_quota_account {
            let entry = self
                .kimi_quota_accounts
                .entry(account.account_key)
                .or_insert_with(|| KimiQuotaAccount {
                    label: String::new(),
                    api_key: String::new(),
                });
            entry.label = account.label;
            if let Some(key) = account.api_key.filter(|key| !key.trim().is_empty()) {
                entry.api_key = key;
            }
        }
        if patch.clear_aliyun_quota == Some(true) {
            self.aliyun_quota = AliyunQuotaSettings::default();
        } else if let Some(aliyun) = patch.aliyun_quota {
            if let Some(label) = aliyun.label {
                self.aliyun_quota.label = label;
            }
            if let Some(id) = aliyun.access_key_id {
                let trimmed = id.trim();
                if !trimmed.is_empty() {
                    trimmed.clone_into(&mut self.aliyun_quota.access_key_id);
                }
            }
            if let Some(secret) = aliyun.access_key_secret {
                let trimmed = secret.trim();
                if !trimmed.is_empty() {
                    trimmed.clone_into(&mut self.aliyun_quota.access_key_secret);
                }
            }
        }
        if let Some(oauth) = patch.codex_quota_oauth {
            self.codex_quota_oauth = oauth;
        }
        if let Some(agy_cli) = patch.enable_agy_cli_quota {
            self.enable_agy_cli_quota = agy_cli;
        }
        *self = self.sanitized();
    }

    #[must_use]
    pub fn sanitized(&self) -> Self {
        let currency = if self.currency.eq_ignore_ascii_case("USD") {
            "USD".to_owned()
        } else {
            "CNY".to_owned()
        };
        let scan_interval_sec = self.scan_interval_sec.clamp(15, 3600);
        let wsl_distros = sanitize_string_list(&self.wsl_distros);
        let hidden_tools = sanitize_hidden_tools(&self.hidden_tools);
        let hidden_quota_cards = sanitize_string_list(&self.hidden_quota_cards);
        let hidden_historical_quota_cards =
            sanitize_string_list(&self.hidden_historical_quota_cards);
        let hidden_quota_tools = sanitize_hidden_quota_tools(&self.hidden_quota_tools);

        let workspace_aliases = self
            .workspace_aliases
            .iter()
            .filter_map(|(key, alias)| {
                let k = key.trim();
                let v = alias.trim();
                (!k.is_empty() && !v.is_empty()).then(|| (k.to_owned(), v.to_owned()))
            })
            .collect();

        let mut sync = self.sync.clone();
        sync.sync_interval_sec = sync.sync_interval_sec.clamp(60, 86_400);
        if sync.device_name.trim().is_empty() {
            sync.device_name = default_device_name();
        }
        if !matches!(sync.backend.as_str(), "local" | "webdav" | "ssh") {
            "local".clone_into(&mut sync.backend);
        }
        if !matches!(
            sync.privacy.workspace_mode.as_str(),
            "auto" | "hashed" | "none"
        ) {
            "auto".clone_into(&mut sync.privacy.workspace_mode);
        }
        if sync.privacy.preset == "strict" {
            sync.privacy.share_request_details = false;
            sync.privacy.share_tool_paths = false;
            sync.privacy.share_quotas = false;
            sync.privacy.share_config_manifest = false;
            sync.privacy.advertise_session_node = false;
            if sync.privacy.workspace_mode != "none" {
                "hashed".clone_into(&mut sync.privacy.workspace_mode);
            }
        }

        Self {
            currency,
            scan_interval_sec,
            include_wsl: self.include_wsl,
            wsl_distros,
            skip_synced_distros: self.skip_synced_distros,
            hidden_devices: sanitize_hidden_devices(&self.hidden_devices),
            hidden_tools,
            hidden_quota_cards,
            hidden_historical_quota_cards,
            hidden_quota_tools,
            workspace_aliases,
            kimi_api_key: self.kimi_api_key.trim().to_owned(),
            kimi_quota_accounts: self
                .kimi_quota_accounts
                .iter()
                .filter(|(key, _)| valid_quota_account_key(key))
                .map(|(key, account)| {
                    let label = account.label.trim();
                    (
                        key.clone(),
                        KimiQuotaAccount {
                            label: if label.is_empty() {
                                key.clone()
                            } else {
                                label.chars().take(80).collect()
                            },
                            api_key: account.api_key.trim().to_owned(),
                        },
                    )
                })
                .collect(),
            aliyun_quota: AliyunQuotaSettings {
                label: self.aliyun_quota.label.trim().chars().take(60).collect(),
                access_key_id: self.aliyun_quota.access_key_id.trim().to_owned(),
                access_key_secret: self.aliyun_quota.access_key_secret.trim().to_owned(),
            },
            codex_quota_oauth: self.codex_quota_oauth,
            enable_agy_cli_quota: self.enable_agy_cli_quota,
            sync,
            ccswitch: CcSwitchSettings {
                enabled: self.ccswitch.enabled,
                db_path: self.ccswitch.db_path.trim().to_owned(),
                interval_sec: self.ccswitch.interval_sec.clamp(30, 86_400),
                include_local: self.ccswitch.include_local,
                allow_coexist: self.ccswitch.allow_coexist,
            },
        }
    }

    /// Return a redacted JSON view safe for HTTP GET responses (never contains plaintext secrets).
    #[must_use]
    pub fn redacted_json(&self, effective_include_wsl: bool) -> Value {
        let dav_url = valid_webdav_url(&self.sync.webdav.url).unwrap_or("");
        json!({
            "currency": self.currency,
            "scanIntervalSec": self.scan_interval_sec,
            "includeWsl": effective_include_wsl,
            "wslDistros": self.wsl_distros,
            "skipSyncedDistros": self.skip_synced_distros,
            "hiddenDevices": self.hidden_devices,
            "hiddenTools": self.hidden_tools,
            "hiddenQuotaCards": self.hidden_quota_cards,
            "hiddenHistoricalQuotaCards": self.hidden_historical_quota_cards,
            "hiddenQuotaTools": self.hidden_quota_tools,
            "workspaceAliases": self.workspace_aliases,
            "hasKimiApiKey": !self.kimi_api_key.is_empty(),
            "kimiQuotaAccounts": self.kimi_quota_accounts.iter().map(|(key, account)| json!({
                "accountKey": key,
                "label": account.label,
                "hasApiKey": !account.api_key.is_empty(),
            })).collect::<Vec<_>>(),
            "aliyunQuota": self.aliyun_quota.redacted_json(),
            "codexQuotaOauth": self.codex_quota_oauth,
            "enableAgyCliQuota": self.enable_agy_cli_quota,
            "sync": {
                "enabled": self.sync.enabled,
                "backend": self.sync.backend,
                "deviceName": self.sync.device_name,
                "syncIntervalSec": self.sync.sync_interval_sec,
                "hasWorkspaceSecret": !self.sync.workspace_secret.is_empty(),
                "privacy": self.sync.privacy,
                "local": self.sync.local,
                "webdav": {
                    "url": dav_url,
                    "username": self.sync.webdav.username,
                    "hasPassword": !self.sync.webdav.password.is_empty(),
                },
                "ssh": self.sync.ssh,
                "sessionNode": {
                    "enabled": self.sync.session_node.enabled,
                    "allowRemoteRead": self.sync.session_node.allow_remote_read,
                    "bindHost": self.sync.session_node.bind_host,
                    "port": self.sync.session_node.port,
                    "advertiseUrl": self.sync.session_node.advertise_url,
                    "hasToken": !self.sync.session_node.token.is_empty(),
                },
                "sessionPeers": self.sync.session_peers.iter().map(|peer| json!({
                    "device": peer.device,
                    "baseUrl": peer.base_url,
                    "hasToken": !peer.token.is_empty(),
                    "mode": if peer.ssh_tunnel.is_some() { "tunnel" } else { "direct" },
                    "sshTunnel": peer.ssh_tunnel.as_ref().map(|t| json!({
                        "host": t.host,
                        "port": t.port,
                        "user": t.user,
                        "identityFile": t.identity_file,
                        "remotePort": t.remote_port,
                    })),
                })).collect::<Vec<_>>(),
            },
            "ccswitch": self.ccswitch,
        })
    }
}

pub(super) fn valid_webdav_url(raw: &str) -> Option<&str> {
    let raw = raw.trim();
    let url = reqwest::Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(raw)
}

/// Keep only registered provider ids, so a stale or hand-edited list cannot name
/// a provider this build does not know.
#[must_use]
pub fn sanitize_hidden_quota_tools(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = raw
        .iter()
        .map(|id| id.trim().to_owned())
        .filter(|id| crate::quota::registry::provider_def(id).is_some())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Split a `hiddenTools` entry into `(optional_device_prefix, tool_key)`.
/// Supports both bare tool keys (`antigravity`, `antigravity@kettu:antigravity~agent`)
/// and device-scoped entries (`local:...`, `wsl:<distro>:...`, `wsl:<distro>:<user>:...`,
/// `peer:<id>:...`).
#[must_use]
pub fn split_device_tool_entry(raw: &str) -> Option<(Option<&str>, &str)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if dm_core::parse_tool_key(trimmed).is_some() {
        return Some((None, trimmed));
    }
    let split_at = if let Some(kettu_pos) = trimmed.find(dm_core::KETTU_TOOL_SEPARATOR) {
        trimmed.get(..kettu_pos)?.rfind(':')
    } else {
        trimmed.rfind(':')
    }?;
    let device = trimmed.get(..split_at)?.trim();
    let tool = trimmed.get(split_at + 1..)?.trim();
    if !device.is_empty() && dm_core::parse_tool_key(tool).is_some() {
        Some((Some(device), tool))
    } else {
        None
    }
}

/// Sanitize `hiddenTools`, accepting both bare `<tool_key>` and device-scoped `<device>:<tool_key>`.
#[must_use]
pub fn sanitize_hidden_tools(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = raw
        .iter()
        .filter_map(|entry| {
            let (device, tool) = split_device_tool_entry(entry)?;
            Some(match device {
                Some(dev) => format!("{dev}:{tool}"),
                None => tool.to_owned(),
            })
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacyUiFile {
    hidden_tools: Vec<String>,
    workspace_aliases: BTreeMap<String, String>,
}

fn default_true() -> bool {
    true
}

fn default_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacted_json_never_leaks_secrets_and_preserves_on_blank_patch() {
        let mut settings = AppSettings::default();
        settings.apply_patch(AppSettingsPatch {
            kimi_api_key: Some("sk-kimi-super-secret-value".into()),
            hidden_tools: Some(vec![
                "cursor".into(),
                "local:antigravity".into(),
                "mac-pro:codex".into(),
                "wsl:Ubuntu:u1:codex".into(),
                "peer:abcdef:kimi-code".into(),
                "invalid-tool".into(),
                "mac-pro:unknown".into(),
            ]),
            ..AppSettingsPatch::default()
        });
        assert_eq!(settings.kimi_api_key, "sk-kimi-super-secret-value");
        assert_eq!(
            settings.hidden_tools,
            vec![
                "cursor",
                "local:antigravity",
                "mac-pro:codex",
                "peer:abcdef:kimi-code",
                "wsl:Ubuntu:u1:codex"
            ]
        );

        let redacted = settings.redacted_json(false);
        let serialized = redacted.to_string();
        assert!(!serialized.contains("sk-kimi-super-secret-value"));
        assert_eq!(redacted["hasKimiApiKey"], true);

        // Blank patch preserves secret.
        settings.apply_patch(AppSettingsPatch {
            kimi_api_key: Some("   ".into()),
            ..AppSettingsPatch::default()
        });
        assert_eq!(settings.kimi_api_key, "sk-kimi-super-secret-value");

        // Explicit clear removes secret.
        settings.apply_patch(AppSettingsPatch {
            clear_kimi_api_key: Some(true),
            ..AppSettingsPatch::default()
        });
        assert_eq!(settings.kimi_api_key, "");
        assert_eq!(settings.redacted_json(false)["hasKimiApiKey"], false);
    }

    #[test]
    fn hidden_quota_tools_keep_registered_providers_only_and_never_stop_collection() {
        let mut settings = AppSettings::default();
        settings.apply_patch(AppSettingsPatch {
            hidden_quota_tools: Some(vec![
                " kimi ".into(),
                "openai".into(),
                "openai".into(),
                "unknown-vendor".into(),
                "codex".into(),
            ]),
            ..AppSettingsPatch::default()
        });
        // Tool ids are not provider ids; the list is keyed by provider.
        assert_eq!(settings.hidden_quota_tools, ["kimi", "openai"]);
        assert_eq!(
            settings.redacted_json(false)["hiddenQuotaTools"],
            json!(["kimi", "openai"])
        );
    }

    #[test]
    fn named_quota_account_rename_preserves_key_without_returning_it() {
        let mut settings = AppSettings::default();
        for (label, api_key) in [
            ("Original", Some("private-key".to_owned())),
            ("Renamed", None),
        ] {
            let patch = AppSettingsPatch {
                kimi_quota_account: Some(KimiQuotaAccountPatch {
                    account_key: "work".into(),
                    label: label.into(),
                    api_key,
                }),
                ..AppSettingsPatch::default()
            };
            assert!(patch.has_valid_quota_account());
            settings.apply_patch(patch);
        }
        assert_eq!(settings.kimi_quota_accounts["work"].api_key, "private-key");
        let redacted = settings.redacted_json(false);
        assert_eq!(
            redacted["kimiQuotaAccounts"],
            json!([{
                "accountKey": "work",
                "hasApiKey": true,
                "label": "Renamed",
            }])
        );
        assert!(!redacted.to_string().contains("private-key"));
    }

    #[test]
    fn aliyun_quota_credentials_redact_secret_and_support_clear() {
        let mut settings = AppSettings::default();
        settings.apply_patch(AppSettingsPatch {
            aliyun_quota: Some(AliyunQuotaPatch {
                label: Some("  阿里云主号  ".to_owned()),
                access_key_id: Some("LTAI5tTestKey1234".to_owned()),
                access_key_secret: Some("SuperSecretValue999".to_owned()),
            }),
            ..AppSettingsPatch::default()
        });
        assert!(settings.aliyun_quota.is_configured());
        assert_eq!(settings.aliyun_quota.label, "阿里云主号");
        let debug_str = format!("{settings:?}");
        assert!(!debug_str.contains("SuperSecretValue999"));
        let redacted = settings.redacted_json(false);
        assert_eq!(
            redacted["aliyunQuota"],
            json!({
                "configured": true,
                "label": "阿里云主号",
                "accessKeyIdMasked": "LTAI****1234",
                "hasAccessKeySecret": true,
            })
        );
        assert!(!redacted.to_string().contains("SuperSecretValue999"));

        // Renaming preserves existing credentials when ID/secret are omitted.
        settings.apply_patch(AppSettingsPatch {
            aliyun_quota: Some(AliyunQuotaPatch {
                label: Some("百炼余额".to_owned()),
                access_key_id: None,
                access_key_secret: None,
            }),
            ..AppSettingsPatch::default()
        });
        assert_eq!(settings.aliyun_quota.access_key_id, "LTAI5tTestKey1234");
        assert_eq!(
            settings.aliyun_quota.access_key_secret,
            "SuperSecretValue999"
        );

        // Clearing removes all fields.
        settings.apply_patch(AppSettingsPatch {
            clear_aliyun_quota: Some(true),
            ..AppSettingsPatch::default()
        });
        assert!(!settings.aliyun_quota.is_configured());
        assert_eq!(settings.aliyun_quota.access_key_secret, "");
    }
}
