//! Redacted `<device>.mcp-skills.json` extensions manifest sync channel.
//!
//! Strictly isolated from usage summary sync: failures never affect usage sync,
//! secrets (env values, HTTP headers, query tokens, CLI flag values, node tokens)
//! are NEVER exported, and applying a peer draft always requires explicit local
//! confirmation and delegates to R4's atomic backup-verified writer.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::Result;
#[cfg(test)]
use anyhow::ensure;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::app_settings::SyncSettings;
use crate::extensions::mcp::{McpUpsertPayload, upsert_server};
use crate::extensions::{ExtError, ExtensionRoots, scan_with_roots};

use super::cache::atomic_json;

pub(crate) const MANIFEST_KIND: &str = "doramonitor-mcp-skills";
pub(crate) const MANIFEST_SUFFIX: &str = ".mcp-skills.json";
const MANIFEST_CACHE_FILE: &str = "peer-manifests.json";
#[cfg(test)]
const MAX_MANIFEST_BYTES: usize = 4 * 1024 * 1024;
#[cfg(test)]
const MAX_MANIFEST_FILES: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedMcpSpec {
    pub tool: String,
    pub tool_label: String,
    pub name: String,
    pub transport: String,
    pub target: String,
    pub args: Vec<String>,
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedSkillMeta {
    pub tool: String,
    pub tool_label: String,
    pub dir_name: String,
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNodeAdvertisement {
    pub enabled: bool,
    pub allow_remote_read: bool,
    pub advertise_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFile {
    pub kind: String,
    pub version: u32,
    pub device: String,
    pub device_id: String,
    pub exported_at: String,
    #[serde(default)]
    pub mcp_servers: Vec<RedactedMcpSpec>,
    #[serde(default)]
    pub skills: Vec<RedactedSkillMeta>,
    #[serde(default)]
    pub session_node: Option<SessionNodeAdvertisement>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SavedManifests {
    pub last_sync: Option<String>,
    pub error: Option<String>,
    pub manifests: Vec<ManifestFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPeerMcpDraftPayload {
    pub peer_device: String,
    pub source_tool: String,
    pub name: String,
    pub target_tool: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub allow_missing_secrets: bool,
    #[serde(default)]
    pub confirm: bool,
}

fn is_secret_flag(arg: &str) -> bool {
    let lower = arg.to_ascii_lowercase();
    let trimmed = lower.trim_start_matches('-');
    matches!(
        trimmed,
        "api-key"
            | "api_key"
            | "apikey"
            | "key"
            | "k"
            | "token"
            | "access-token"
            | "auth-token"
            | "secret"
            | "client-secret"
            | "password"
            | "passwd"
            | "pass"
            | "pwd"
            | "bearer"
            | "authorization"
    )
}

fn redact_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut redact_next = false;
    for arg in args {
        if redact_next {
            out.push("***".to_owned());
            redact_next = false;
            continue;
        }
        if let Some((flag, _val)) = arg.split_once('=') {
            if is_secret_flag(flag) {
                out.push(format!("{flag}=***"));
                continue;
            }
        }
        if arg.starts_with('-') && is_secret_flag(arg) {
            out.push(arg.clone());
            redact_next = true;
            continue;
        }
        out.push(arg.clone());
    }
    out
}

fn redact_target(transport: &str, target: &str) -> String {
    if transport == "stdio" {
        return target.to_owned();
    }
    let Ok(mut url) = reqwest::Url::parse(target) else {
        return target.to_owned();
    };
    if url.password().is_some() {
        let _ = url.set_password(Some("***"));
    }
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| {
            let kl = k.to_ascii_lowercase();
            let secret = matches!(
                kl.as_str(),
                "api_key"
                    | "api-key"
                    | "apikey"
                    | "key"
                    | "token"
                    | "access_token"
                    | "auth"
                    | "authorization"
                    | "secret"
                    | "password"
                    | "sig"
                    | "signature"
            );
            (
                k.into_owned(),
                if secret {
                    "***".to_owned()
                } else {
                    v.into_owned()
                },
            )
        })
        .collect();
    if !pairs.is_empty() {
        let mut ser = url.query_pairs_mut();
        ser.clear();
        for (k, v) in pairs {
            ser.append_pair(&k, &v);
        }
    }
    url.into()
}

pub(crate) fn build_local_manifest(
    roots: &ExtensionRoots,
    settings: &SyncSettings,
    device_id: &str,
) -> ManifestFile {
    let inv = scan_with_roots(roots);
    // Global MCP specs only — never leak local project filesystem paths.
    let mcp_servers = inv
        .mcp_servers
        .into_iter()
        .filter(|srv| srv.scope == "global")
        .map(|srv| RedactedMcpSpec {
            tool: srv.tool.to_owned(),
            tool_label: srv.tool_label.to_owned(),
            name: srv.name,
            transport: srv.transport.to_owned(),
            target: redact_target(srv.transport, &srv.target),
            args: redact_args(&srv.args),
            env_keys: srv.env_keys,
            header_keys: srv.header_keys,
            disabled: srv.disabled,
        })
        .collect();

    let skills = inv
        .skills
        .into_iter()
        .filter(|sk| !sk.read_only)
        .map(|sk| RedactedSkillMeta {
            tool: sk.tool.to_owned(),
            tool_label: sk.tool_label.to_owned(),
            dir_name: sk.dir_name,
            name: sk.name,
            description: sk.description,
        })
        .collect();

    // Never include session_node.token in sync manifest!
    let session_node = settings.privacy.advertise_session_node.then(|| {
        let url = settings.session_node.advertise_url.trim();
        SessionNodeAdvertisement {
            enabled: settings.session_node.enabled,
            allow_remote_read: settings.session_node.allow_remote_read,
            advertise_url: (!url.is_empty()).then(|| url.to_owned()),
        }
    });

    ManifestFile {
        kind: MANIFEST_KIND.to_owned(),
        version: 1,
        device: settings.device_name.clone(),
        device_id: device_id.to_owned(),
        exported_at: Utc::now().to_rfc3339(),
        mcp_servers,
        skills,
        session_node,
    }
}

pub(crate) fn load_cached(data_dir: &Path) -> SavedManifests {
    fs::read(data_dir.join(MANIFEST_CACHE_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SavedManifests>(&bytes).ok())
        .unwrap_or_default()
}

pub(crate) fn save_cached(data_dir: &Path, saved: &SavedManifests) -> Result<()> {
    atomic_json(&data_dir.join(MANIFEST_CACHE_FILE), saved)
}

/// Exchange `<device>.mcp-skills.json` over local sync folder independently of usage sync.
#[cfg(test)]
pub(crate) fn exchange_local(
    root: &Path,
    filename: &str,
    own_manifest: &ManifestFile,
) -> Result<Vec<ManifestFile>> {
    ensure!(
        filename.ends_with(MANIFEST_SUFFIX)
            && !filename.contains("..")
            && !filename.contains('/')
            && !filename.contains('\\'),
        "invalid manifest filename"
    );
    fs::create_dir_all(root)?;
    let bytes = serde_json::to_vec_pretty(own_manifest)?;
    ensure!(bytes.len() <= MAX_MANIFEST_BYTES, "manifest too large");
    let dest = root.join(filename);
    let tmp = root.join(format!(".{filename}.tmp"));
    fs::write(&tmp, &bytes)?;
    fs::rename(&tmp, &dest)?;

    let mut peers = BTreeMap::new();
    let entries = fs::read_dir(root)?;
    let mut seen_files = 0usize;
    for entry in entries.flatten() {
        if seen_files >= MAX_MANIFEST_FILES {
            break;
        }
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if !name.ends_with(MANIFEST_SUFFIX) || name == filename {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_MANIFEST_BYTES as u64 {
            continue;
        }
        seen_files += 1;
        let Ok(raw) = fs::read(entry.path()) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_slice::<ManifestFile>(&raw) else {
            continue;
        };
        if parsed.kind != MANIFEST_KIND {
            continue;
        }
        if parsed.device_id == own_manifest.device_id || parsed.device == own_manifest.device {
            continue;
        }
        let key = if parsed.device_id.is_empty() {
            parsed.device.clone()
        } else {
            parsed.device_id.clone()
        };
        let replace = peers
            .get(&key)
            .is_none_or(|old: &ManifestFile| old.exported_at < parsed.exported_at);
        if replace {
            peers.insert(key, parsed);
        }
    }
    Ok(peers.into_values().collect())
}

/// Parse peer manifest bytes into deduplicated peer `ManifestFile` entries.
pub(crate) fn decode_peer_manifests(
    payloads: Vec<Vec<u8>>,
    own_device_id: &str,
    own_device: &str,
) -> Vec<ManifestFile> {
    let mut peers = BTreeMap::new();
    for raw in payloads {
        let Ok(parsed) = serde_json::from_slice::<ManifestFile>(&raw) else {
            continue;
        };
        if parsed.kind != MANIFEST_KIND {
            continue;
        }
        if parsed.device_id == own_device_id || parsed.device == own_device {
            continue;
        }
        let key = if parsed.device_id.is_empty() {
            parsed.device.clone()
        } else {
            parsed.device_id.clone()
        };
        let replace = peers
            .get(&key)
            .is_none_or(|old: &ManifestFile| old.exported_at < parsed.exported_at);
        if replace {
            peers.insert(key, parsed);
        }
    }
    peers.into_values().collect()
}

/// Async manifest exchange over Local, `WebDAV`, or SSH backends.
/// Errors are stored strictly in `peer-manifests.json` and NEVER fail usage sync.
pub(crate) async fn sync_manifest_async(
    data_dir: &Path,
    settings: &SyncSettings,
    device_id: &str,
    safe_device: &str,
    cancel: &tokio_util::sync::CancellationToken,
) {
    if !settings.privacy.share_config_manifest {
        return;
    }
    let Some(home) = dirs::home_dir() else {
        return;
    };
    let roots = ExtensionRoots {
        home,
        data_dir: data_dir.to_path_buf(),
        authorized_projects: std::collections::BTreeSet::new(),
    };
    let own = build_local_manifest(&roots, settings, device_id);
    let Ok(bytes) = serde_json::to_vec_pretty(&own) else {
        return;
    };
    let filename = format!("{safe_device}{MANIFEST_SUFFIX}");
    let mut saved = load_cached(data_dir);
    match super::transport::exchange_manifests(settings, &filename, &bytes, cancel).await {
        Ok(raw_peers) => {
            let payloads = raw_peers.into_iter().map(|(_, bytes)| bytes).collect();
            saved.manifests = decode_peer_manifests(payloads, &own.device_id, &own.device);
            saved.last_sync = Some(Utc::now().to_rfc3339());
            saved.error = None;
        }
        Err(_) => {
            saved.error = Some("manifest_sync_failed".to_owned());
        }
    }
    let _ = save_cached(data_dir, &saved);
}

#[cfg(test)]
pub(crate) fn sync_manifest_best_effort(
    data_dir: &Path,
    roots: &ExtensionRoots,
    settings: &SyncSettings,
    device_id: &str,
    safe_device: &str,
) {
    if !settings.privacy.share_config_manifest {
        return;
    }
    let mut saved = load_cached(data_dir);
    if settings.backend != "local" {
        saved.error = Some("manifest_backend_local_only".to_owned());
        let _ = save_cached(data_dir, &saved);
        return;
    }
    let sync_root = Path::new(settings.local.path.trim());
    if sync_root.as_os_str().is_empty() {
        saved.error = Some("manifest_invalid_root".to_owned());
        let _ = save_cached(data_dir, &saved);
        return;
    }
    let own = build_local_manifest(roots, settings, device_id);
    let filename = format!("{safe_device}{MANIFEST_SUFFIX}");
    match exchange_local(sync_root, &filename, &own) {
        Ok(peers) => {
            saved.manifests = peers;
            saved.last_sync = Some(Utc::now().to_rfc3339());
            saved.error = None;
        }
        Err(_) => {
            saved.error = Some("manifest_sync_failed".to_owned());
        }
    }
    let _ = save_cached(data_dir, &saved);
}

/// Apply a cached peer MCP spec as a local R4 write ONLY after explicit confirmation
/// and local secret completion (peer manifest contains redacted keys only).
pub(crate) fn apply_peer_mcp_draft(
    roots: &ExtensionRoots,
    payload: &ApplyPeerMcpDraftPayload,
) -> Result<Value, ExtError> {
    if !payload.confirm {
        return Err(ExtError::ConfirmationRequired);
    }
    let cached = load_cached(&roots.data_dir);
    let peer = cached
        .manifests
        .iter()
        .find(|m| m.device == payload.peer_device || m.device_id == payload.peer_device)
        .ok_or(ExtError::NotFound)?;
    let entry = peer
        .mcp_servers
        .iter()
        .find(|s| s.name == payload.name && s.tool == payload.source_tool)
        .ok_or(ExtError::NotFound)?;

    if !payload.allow_missing_secrets {
        for key in &entry.env_keys {
            if payload.env.get(key).is_none_or(|v| v.trim().is_empty()) {
                return Err(ExtError::InvalidSpec);
            }
        }
        for key in &entry.header_keys {
            if payload.headers.get(key).is_none_or(|v| v.trim().is_empty()) {
                return Err(ExtError::InvalidSpec);
            }
        }
    }

    let upsert = McpUpsertPayload {
        tool: payload.target_tool.clone(),
        name: entry.name.clone(),
        scope: Some("global".to_owned()),
        project_path: None,
        transport: entry.transport.clone(),
        target: entry.target.clone(),
        args: entry.args.clone(),
        env: payload.env.clone(),
        preserve_env_keys: Vec::new(),
        headers: payload.headers.clone(),
        preserve_header_keys: Vec::new(),
        disabled: entry.disabled,
    };
    let mut applied = upsert_server(roots, &upsert)?;
    applied["appliedFromPeer"] = json!(peer.device);
    Ok(applied)
}

#[cfg(test)]
pub(crate) fn ensure_no_leaked_secrets(
    manifest: &ManifestFile,
    secret_values: &[&str],
) -> Result<()> {
    let serialized = serde_json::to_string(manifest)?;
    for secret in secret_values {
        if !secret.is_empty() && serialized.contains(secret) {
            anyhow::bail!("manifest leaked secret value");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_settings::SessionNodeSettings;
    use crate::extensions::mcp::{McpUpsertPayload, upsert_server};

    #[allow(clippy::too_many_lines)]
    #[test]
    fn manifest_redacts_secrets_and_applies_draft_with_local_secrets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let alice_home = dir.path().join("alice-home");
        let alice_data = dir.path().join("alice-data");
        let bob_home = dir.path().join("bob-home");
        let bob_data = dir.path().join("bob-data");
        let shared = dir.path().join("shared");
        for p in [&alice_home, &alice_data, &bob_home, &bob_data, &shared] {
            fs::create_dir_all(p)?;
        }

        let alice_roots = ExtensionRoots::from_home(alice_home, alice_data);
        upsert_server(
            &alice_roots,
            &McpUpsertPayload {
                tool: "claude-code".into(),
                name: "ctx".into(),
                scope: None,
                project_path: None,
                transport: "http".into(),
                target: "https://mcp.example.com/sse?api_key=url-secret-111&mode=fast".into(),
                args: Vec::new(),
                env: BTreeMap::new(),
                preserve_env_keys: Vec::new(),
                headers: BTreeMap::from([("Authorization".into(), "Bearer hdr-secret-222".into())]),
                preserve_header_keys: Vec::new(),
                disabled: false,
            },
        )?;
        upsert_server(
            &alice_roots,
            &McpUpsertPayload {
                tool: "claude-code".into(),
                name: "cli-srv".into(),
                scope: None,
                project_path: None,
                transport: "stdio".into(),
                target: "npx".into(),
                args: vec![
                    "-y".into(),
                    "pkg".into(),
                    "--api-key".into(),
                    "arg-secret-333".into(),
                ],
                env: BTreeMap::from([("API_KEY".into(), "env-secret-444".into())]),
                preserve_env_keys: Vec::new(),
                headers: BTreeMap::new(),
                preserve_header_keys: Vec::new(),
                disabled: false,
            },
        )?;

        let mut alice_cfg = SyncSettings {
            device_name: "Alice".into(),
            backend: "local".into(),
            session_node: SessionNodeSettings {
                enabled: true,
                allow_remote_read: true,
                bind_host: "127.0.0.1".into(),
                port: 0,
                advertise_url: "http://100.64.0.1:4100".into(),
                token: "node-token-secret-555".into(),
            },
            ..SyncSettings::default()
        };
        alice_cfg.privacy.share_config_manifest = true;
        alice_cfg.privacy.advertise_session_node = true;
        alice_cfg.local.path = shared.display().to_string();

        let manifest = build_local_manifest(&alice_roots, &alice_cfg, "dev-alice");
        ensure_no_leaked_secrets(
            &manifest,
            &[
                "url-secret-111",
                "hdr-secret-222",
                "arg-secret-333",
                "env-secret-444",
                "node-token-secret-555",
            ],
        )?;
        assert!(
            manifest
                .session_node
                .as_ref()
                .is_some_and(|s| s.allow_remote_read)
        );

        // Exchange Alice -> shared -> Bob
        exchange_local(&shared, "Alice.mcp-skills.json", &manifest)?;
        let bob_roots = ExtensionRoots::from_home(bob_home, bob_data.clone());
        let mut bob_cfg = SyncSettings {
            device_name: "Bob".into(),
            backend: "local".into(),
            ..SyncSettings::default()
        };
        bob_cfg.privacy.share_config_manifest = true;
        bob_cfg.local.path = shared.display().to_string();
        sync_manifest_best_effort(&bob_data, &bob_roots, &bob_cfg, "dev-bob", "Bob");

        let cached = load_cached(&bob_data);
        assert!(cached.error.is_none());
        assert_eq!(cached.manifests.len(), 1);
        assert_eq!(cached.manifests[0].device, "Alice");

        // Reject unconfirmed apply
        assert_eq!(
            apply_peer_mcp_draft(
                &bob_roots,
                &ApplyPeerMcpDraftPayload {
                    peer_device: "Alice".into(),
                    source_tool: "claude-code".into(),
                    name: "cli-srv".into(),
                    target_tool: "codex".into(),
                    env: BTreeMap::new(),
                    headers: BTreeMap::new(),
                    allow_missing_secrets: false,
                    confirm: false,
                },
            )
            .unwrap_err(),
            ExtError::ConfirmationRequired
        );

        // Reject missing required local secret unless explicitly allowed
        assert_eq!(
            apply_peer_mcp_draft(
                &bob_roots,
                &ApplyPeerMcpDraftPayload {
                    peer_device: "Alice".into(),
                    source_tool: "claude-code".into(),
                    name: "cli-srv".into(),
                    target_tool: "codex".into(),
                    env: BTreeMap::new(),
                    headers: BTreeMap::new(),
                    allow_missing_secrets: false,
                    confirm: true,
                },
            )
            .unwrap_err(),
            ExtError::InvalidSpec
        );

        // Confirmed apply with Bob's own local secret succeeds into Codex TOML
        apply_peer_mcp_draft(
            &bob_roots,
            &ApplyPeerMcpDraftPayload {
                peer_device: "Alice".into(),
                source_tool: "claude-code".into(),
                name: "cli-srv".into(),
                target_tool: "codex".into(),
                env: BTreeMap::from([("API_KEY".into(), "bob-own-key".into())]),
                headers: BTreeMap::new(),
                allow_missing_secrets: false,
                confirm: true,
            },
        )?;
        let bob_inv = scan_with_roots(&bob_roots);
        assert!(
            bob_inv
                .mcp_servers
                .iter()
                .any(|s| s.tool == "codex" && s.name == "cli-srv")
        );
        Ok(())
    }
}
