use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::Path;
use std::sync::{Arc, RwLock};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::app_settings::{AppSettings, SyncSettings};

use super::summary::Summary;

const CACHE_DIR: &str = "remote-cache";
const CACHE_FILE: &str = "peers-v7.json";

#[derive(Deserialize, Serialize)]
struct SavedPeers {
    connection: String,
    peers: Arc<[Summary]>,
}

#[derive(Default)]
pub(crate) struct Cache {
    state: RwLock<Option<SavedPeers>>,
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

pub(super) fn peer_id(summary: &Summary) -> String {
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
                serde_json::from_reader(BufReader::new(file)).ok()
            });
        Self {
            state: RwLock::new(state),
        }
    }

    pub(super) fn snapshot(&self, settings: &SyncSettings) -> Arc<[Summary]> {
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
            peers: peers.into(),
        };
        atomic_json(&data_dir.join(CACHE_DIR).join(CACHE_FILE), &next)?;
        *self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(next);
        Ok(())
    }
}
