use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use anyhow::{Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::app_settings::{AppSettings, SyncSettings};

use super::summary::Summary;

const CACHE_DIR: &str = "remote-cache";
const CACHE_FILE: &str = "peers-v7.json";

#[derive(Deserialize, Serialize)]
struct SavedPeers {
    connection: String,
    #[serde(default)]
    saved_at: Option<String>,
    #[serde(default)]
    peer_count: Option<usize>,
    peers: Arc<[Summary]>,
}

pub(crate) struct Cache {
    state: RwLock<Option<SavedPeers>>,
    generation: AtomicU64,
}

impl Default for Cache {
    fn default() -> Self {
        Self {
            state: RwLock::new(None),
            generation: AtomicU64::new(1),
        }
    }
}

pub(super) fn atomic_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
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
        Self {
            state: RwLock::new(state),
            generation: AtomicU64::new(1),
        }
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub(crate) fn snapshot(&self, settings: &SyncSettings) -> Arc<[Summary]> {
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

    pub(super) fn publish(
        &self,
        data_dir: &Path,
        settings: &SyncSettings,
        peers: Vec<Summary>,
    ) -> Result<()> {
        let connection = connection_key(settings);
        let current = AppSettings::load_from_dir(data_dir)?.sync;
        if !current.enabled || connection != connection_key(&current) {
            return Ok(());
        }
        let next = SavedPeers {
            connection,
            saved_at: Some(Utc::now().to_rfc3339()),
            peer_count: Some(peers.len()),
            peers: peers.into(),
        };
        atomic_json(&data_dir.join(CACHE_DIR).join(CACHE_FILE), &next)?;
        *self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(next);
        self.generation.fetch_add(1, Ordering::AcqRel);
        Ok(())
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
}
