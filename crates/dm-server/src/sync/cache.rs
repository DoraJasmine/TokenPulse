use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use anyhow::{Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::app_settings::{AppSettings, SyncSettings};

use super::summary::Summary;

const CACHE_DIR: &str = "remote-cache";
const CACHE_FILE: &str = "peers-v7.json";
const REMOTE_CACHE_FILE: &str = "remote-peers-v7.json";

#[derive(Deserialize, Serialize)]
struct SavedPeers {
    connection: String,
    #[serde(default)]
    saved_at: Option<String>,
    #[serde(default)]
    peer_count: Option<usize>,
    peers: Arc<[Arc<Summary>]>,
}

#[derive(Deserialize, Serialize)]
struct SavedRemotePeers {
    #[serde(default)]
    saved_at: Option<String>,
    #[serde(default)]
    peer_count: Option<usize>,
    peers: BTreeMap<String, Arc<Summary>>,
}

struct MergedSnapshot {
    key: String,
    generation: u64,
    peers: Arc<[Arc<Summary>]>,
}

pub(crate) struct Cache {
    state: RwLock<Option<SavedPeers>>,
    remote: RwLock<BTreeMap<String, Arc<Summary>>>,
    merged: RwLock<Option<MergedSnapshot>>,
    disk: Mutex<()>,
    generation: AtomicU64,
}

impl Default for Cache {
    fn default() -> Self {
        Self {
            state: RwLock::new(None),
            remote: RwLock::new(BTreeMap::new()),
            merged: RwLock::new(None),
            disk: Mutex::new(()),
            generation: AtomicU64::new(1),
        }
    }
}

pub(crate) fn atomic_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let parent = path.parent().context("sync path has no parent")?;
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut out = BufWriter::new(file.as_file_mut());
        serde_json::to_writer(&mut out, value)?;
        out.flush()?;
    }
    file.persist(path)?;
    Ok(())
}

fn connection_key(settings: &SyncSettings) -> String {
    let mut digest = Sha256::new();
    let source: Vec<&str> = match settings.backend.as_str() {
        "webdav" => vec![&settings.webdav.url, &settings.webdav.username],
        "ssh" => vec![
            &settings.ssh.host,
            &settings.ssh.user,
            &settings.ssh.remote_path,
        ],
        _ => vec![&settings.local.path],
    };
    digest.update(settings.ssh.port.to_be_bytes());
    for value in [&settings.backend, &settings.device_name]
        .into_iter()
        .map(String::as_str)
        .chain(source)
    {
        digest.update(value.as_bytes());
        digest.update([0]);
    }
    hex::encode(digest.finalize())
}

pub(crate) fn peer_id(summary: &Summary) -> String {
    let mut digest = Sha256::new();
    digest.update(summary.device.as_bytes());
    digest.update([0]);
    digest.update(summary.device_id.as_deref().unwrap_or_default().as_bytes());
    format!("peer:{}", hex::encode(&digest.finalize()[..16]))
}

fn snapshot_key(settings: &SyncSettings) -> String {
    let mut digest = Sha256::new();
    digest.update([u8::from(settings.enabled)]);
    digest.update(connection_key(settings).as_bytes());
    digest.update([0]);
    let mut devices: Vec<&str> = settings
        .session_peers
        .iter()
        .map(|p| p.device.trim())
        .filter(|d| !d.is_empty())
        .collect();
    devices.sort_unstable();
    devices.dedup();
    for device in devices {
        digest.update(device.as_bytes());
        digest.update([0]);
    }
    hex::encode(digest.finalize())
}

impl Cache {
    pub(crate) fn open(data_dir: &Path) -> Self {
        let state = File::open(data_dir.join(CACHE_DIR).join(CACHE_FILE))
            .ok()
            .and_then(|file| {
                // Keep the startup bound in step with the transport's total payload limit.
                if file.metadata().ok()?.len() > 128 * 1024 * 1024 {
                    return None;
                }
                let saved: SavedPeers = serde_json::from_reader(BufReader::new(file)).ok()?;
                if saved
                    .peer_count
                    .is_some_and(|count| count != saved.peers.len())
                {
                    return None;
                }
                for peer in &*saved.peers {
                    if peer.validate().is_err() {
                        return None;
                    }
                }
                Some(saved)
            });
        let remote = File::open(data_dir.join(CACHE_DIR).join(REMOTE_CACHE_FILE))
            .ok()
            .and_then(|file| {
                if file.metadata().ok()?.len() > 128 * 1024 * 1024 {
                    return None;
                }
                let saved: SavedRemotePeers = serde_json::from_reader(BufReader::new(file)).ok()?;
                if saved
                    .peer_count
                    .is_some_and(|count| count != saved.peers.len())
                {
                    return None;
                }
                for peer in saved.peers.values() {
                    if peer.validate().is_err() {
                        return None;
                    }
                }
                Some(saved.peers)
            })
            .unwrap_or_default();
        Self {
            state: RwLock::new(state),
            remote: RwLock::new(remote),
            merged: RwLock::new(None),
            disk: Mutex::new(()),
            generation: AtomicU64::new(1),
        }
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub(crate) fn directory_snapshot(&self, settings: &SyncSettings) -> Arc<[Arc<Summary>]> {
        if !settings.enabled {
            return Arc::default();
        }
        let state = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match state.as_ref() {
            Some(state) if state.connection == connection_key(settings) => Arc::clone(&state.peers),
            _ => Arc::default(),
        }
    }

    // Identity aliases must survive directory/remote deduplication. Keep this unfiltered
    // so disabling a connection does not discard its historical device identity.
    pub(crate) fn remote_identities(&self, settings: &SyncSettings) -> Vec<Arc<Summary>> {
        let remote = self
            .remote
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        settings
            .session_peers
            .iter()
            .filter_map(|peer| remote.get(peer.device.trim()).cloned())
            .collect()
    }

    pub(crate) fn snapshot(&self, settings: &SyncSettings) -> Arc<[Arc<Summary>]> {
        let key = snapshot_key(settings);
        let generation = self.generation();
        {
            let cached = self
                .merged
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(entry) = cached.as_ref() {
                if entry.generation == generation && entry.key == key {
                    return Arc::clone(&entry.peers);
                }
            }
        }

        let dir_peers = self.directory_snapshot(settings);
        let active_remote: BTreeSet<&str> = settings
            .session_peers
            .iter()
            .map(|p| p.device.trim())
            .filter(|d| !d.is_empty())
            .collect();
        let remote_guard = self
            .remote
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let active_remote_summaries: Vec<&Arc<Summary>> = remote_guard
            .iter()
            .filter(|(name, _)| active_remote.contains(name.as_str()))
            .map(|(_, summary)| summary)
            .collect();

        let merged: Arc<[Arc<Summary>]> = if active_remote_summaries.is_empty() {
            dir_peers
        } else if dir_peers.is_empty() {
            active_remote_summaries.into_iter().cloned().collect()
        } else {
            let mut combined = dir_peers.to_vec();
            for remote in active_remote_summaries {
                let duplicate_idx = combined.iter().position(|existing| {
                    existing.device == remote.device
                        || (existing.device_id.is_some() && existing.device_id == remote.device_id)
                });
                match duplicate_idx {
                    Some(idx) => {
                        if combined[idx].generated_at() <= remote.generated_at() {
                            combined[idx] = Arc::clone(remote);
                        }
                    }
                    None => combined.push(Arc::clone(remote)),
                }
            }
            combined.into()
        };
        drop(remote_guard);

        let mut cached = self
            .merged
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *cached = Some(MergedSnapshot {
            key,
            generation,
            peers: Arc::clone(&merged),
        });
        merged
    }

    pub(super) fn publish(
        &self,
        data_dir: &Path,
        settings: &SyncSettings,
        peers: Vec<Summary>,
    ) -> Result<()> {
        let _disk = self
            .disk
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let connection = connection_key(settings);
        let current = AppSettings::load_from_dir(data_dir)?.sync;
        if !current.enabled || connection != connection_key(&current) {
            return Ok(());
        }
        let next = SavedPeers {
            connection,
            saved_at: Some(Utc::now().to_rfc3339()),
            peer_count: Some(peers.len()),
            peers: peers.into_iter().map(Arc::new).collect(),
        };
        atomic_json(&data_dir.join(CACHE_DIR).join(CACHE_FILE), &next)?;
        *self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(next);
        *self
            .merged
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        self.generation.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    pub(crate) fn upsert_remote_peer(
        &self,
        data_dir: &Path,
        device: &str,
        mut summary: Summary,
    ) -> Result<bool> {
        let device = device.trim();
        if device.is_empty() {
            anyhow::bail!("blank remote device name");
        }
        device.clone_into(&mut summary.device);
        summary.validate()?;
        let new_hash = summary.content_hash();

        let _disk = self
            .disk
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut peers = self
            .remote
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if peers
            .get(device)
            .is_some_and(|existing| existing.content_hash() == new_hash)
        {
            return Ok(false);
        }
        peers.insert(device.to_owned(), Arc::new(summary));
        self.save_remote(data_dir, peers)?;
        Ok(true)
    }

    fn save_remote(&self, data_dir: &Path, peers: BTreeMap<String, Arc<Summary>>) -> Result<()> {
        let saved = SavedRemotePeers {
            saved_at: Some(Utc::now().to_rfc3339()),
            peer_count: Some(peers.len()),
            peers,
        };
        atomic_json(&data_dir.join(CACHE_DIR).join(REMOTE_CACHE_FILE), &saved)?;
        *self
            .remote
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = saved.peers;
        *self
            .merged
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        self.generation.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    pub(crate) fn retain_remote_peers(
        &self,
        data_dir: &Path,
        active_devices: &BTreeSet<String>,
    ) -> Result<bool> {
        let _disk = self
            .disk
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Serialize with a pending save before checking membership: the in-memory
        // map isn't replaced until that save has successfully reached disk.
        let retained = {
            let peers = self
                .remote
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if peers.keys().all(|name| active_devices.contains(name)) {
                return Ok(false);
            }
            peers
                .iter()
                .filter(|(name, _)| active_devices.contains(*name))
                .map(|(name, summary)| (name.clone(), Arc::clone(summary)))
                .collect()
        };
        self.save_remote(data_dir, retained)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_sync(path: &Path, enabled: bool) -> SyncSettings {
        SyncSettings {
            enabled,
            backend: "local".to_owned(),
            device_name: "alice".to_owned(),
            local: crate::app_settings::LocalSyncBackend {
                path: path.display().to_string(),
            },
            ..SyncSettings::default()
        }
    }

    fn save_sync(data_dir: &Path, sync: &SyncSettings) -> Result<()> {
        AppSettings::update_in_dir(data_dir, |app| {
            app.sync = sync.clone();
            Ok(())
        })?;
        Ok(())
    }

    #[test]
    fn publish_advances_generation_and_reload_matches() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let sync = test_sync(dir.path(), true);
        save_sync(dir.path(), &sync)?;
        let cache = Cache::open(dir.path());
        assert_eq!(cache.generation(), 1);
        let peer: Summary = serde_json::from_value(serde_json::json!({
            "version": 7,
            "device": "bob",
            "days": {"2026-12-10": {"codex": {"gpt-5": {"i": 12, "req": 1}}}}
        }))?;
        cache.publish(dir.path(), &sync, vec![peer])?;
        assert_eq!(cache.generation(), 2);
        assert_eq!(cache.snapshot(&sync).len(), 1);

        let reopened = Cache::open(dir.path());
        assert_eq!(reopened.snapshot(&sync).len(), 1);
        assert_eq!(reopened.snapshot(&sync)[0].device, "bob");

        // Changing connection isolates old cache snapshot and rejects stale publish.
        let mut other = test_sync(&dir.path().join("other"), true);
        other.device_name = "alice".to_owned();
        assert!(reopened.snapshot(&other).is_empty());
        save_sync(dir.path(), &other)?;
        let g_before = reopened.generation();
        reopened.publish(dir.path(), &sync, Vec::new())?;
        assert_eq!(reopened.generation(), g_before);
        Ok(())
    }

    #[test]
    fn corrupt_or_mismatched_cache_file_falls_back_to_empty() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let sync = test_sync(dir.path(), true);
        let cache_path = dir.path().join(CACHE_DIR).join(CACHE_FILE);
        fs::create_dir_all(cache_path.parent().context("parent")?)?;

        fs::write(&cache_path, "{corrupt json")?;
        assert!(Cache::open(dir.path()).snapshot(&sync).is_empty());

        let tampered = serde_json::json!({
            "connection": connection_key(&sync),
            "peer_count": 3,
            "peers": [{"version": 7, "device": "bob"}]
        });
        fs::write(&cache_path, serde_json::to_vec(&tampered)?)?;
        assert!(Cache::open(dir.path()).snapshot(&sync).is_empty());

        let invalid_peer = serde_json::json!({
            "connection": connection_key(&sync),
            "peer_count": 1,
            "peers": [{"version": 99, "device": "bob"}]
        });
        fs::write(&cache_path, serde_json::to_vec(&invalid_peer)?)?;
        assert!(Cache::open(dir.path()).snapshot(&sync).is_empty());
        Ok(())
    }

    #[test]
    fn remote_peers_merge_without_directory_sync_and_survive_publish() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut sync = test_sync(dir.path(), false);
        sync.session_peers
            .push(crate::app_settings::SessionPeerEntry {
                device: "xiaoxin".to_owned(),
                base_url: "ssh-tunnel://192.168.3.175:22".to_owned(),
                token: "tok".to_owned(),
                enabled: true,
                ssh_tunnel: None,
                ssh_target: None,
            });
        save_sync(dir.path(), &sync)?;

        let cache = Cache::open(dir.path());
        let remote_peer: Summary = serde_json::from_value(serde_json::json!({
            "version": 7,
            "device": "remote-hostname",
            "deviceId": "remote-id-1",
            "generatedAt": "2026-12-12T10:00:00Z",
            "days": {"2026-12-12": {"codex": {"gpt-5": {"i": 100, "req": 2}}}}
        }))?;
        // Upsert normalizes device label to configured peer name ("xiaoxin") and works with sync.enabled = false.
        assert!(cache.upsert_remote_peer(dir.path(), "xiaoxin", remote_peer.clone())?);
        let snap = cache.snapshot(&sync);
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].device, "xiaoxin");

        // Identical content with newer timestamp does not bump generation.
        let g_before = cache.generation();
        let mut same_content: Summary = serde_json::from_value(serde_json::json!({
            "version": 7,
            "device": "remote-hostname",
            "deviceId": "remote-id-1",
            "generatedAt": "2026-12-12T10:05:00Z",
            "days": {"2026-12-12": {"codex": {"gpt-5": {"i": 100, "req": 2}}}}
        }))?;
        same_content.device = "xiaoxin".to_owned();
        assert!(!cache.upsert_remote_peer(dir.path(), "xiaoxin", same_content)?);
        assert_eq!(cache.generation(), g_before);

        // Enabling directory sync & publishing another peer preserves remote peer too.
        sync.enabled = true;
        save_sync(dir.path(), &sync)?;
        let dir_peer: Summary = serde_json::from_value(serde_json::json!({
            "version": 7,
            "device": "wsl",
            "deviceId": "wsl-id-1",
            "generatedAt": "2026-12-12T09:00:00Z",
            "days": {"2026-12-12": {"claude": {"claude-sonnet-4-6": {"i": 50, "req": 1}}}}
        }))?;
        cache.publish(dir.path(), &sync, vec![dir_peer])?;
        assert_eq!(cache.directory_snapshot(&sync).len(), 1);
        let merged = cache.snapshot(&sync);
        assert_eq!(merged.len(), 2);
        assert!(merged.iter().any(|p| p.device == "wsl"));
        assert!(merged.iter().any(|p| p.device == "xiaoxin"));

        // Reopening from disk preserves both caches.
        let reopened = Cache::open(dir.path());
        assert_eq!(reopened.snapshot(&sync).len(), 2);

        // An unchanged configuration must not invalidate cached snapshots. A
        // same-size peer replacement must still remove the stale device.
        let generation = reopened.generation();
        let active = BTreeSet::from(["xiaoxin".to_owned()]);
        assert!(!reopened.retain_remote_peers(dir.path(), &active)?);
        assert_eq!(reopened.generation(), generation);
        let replaced = BTreeSet::from(["another-device".to_owned()]);
        assert!(reopened.retain_remote_peers(dir.path(), &replaced)?);
        assert_eq!(Cache::open(dir.path()).snapshot(&sync).len(), 1);
        sync.session_peers.clear();
        assert_eq!(reopened.snapshot(&sync).len(), 1);
        assert_eq!(reopened.snapshot(&sync)[0].device, "wsl");
        Ok(())
    }
}
