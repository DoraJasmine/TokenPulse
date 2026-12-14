//! Persistent disk & memory SWR caches for MCP/Skills inventory and remote peer sessions.
//!
//! Guarantees instant startup loads (<5ms) after app restart via `<data_dir>/extensions-cache.json`
//! and `<data_dir>/remote-sessions-cache.json`, combined with lightweight directory/file `mtime`
//! fingerprinting so unchanged directories are never re-parsed.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{ExtensionRoots, ExtensionsInventory};

const EXT_CACHE_FILE: &str = "extensions-cache.json";
const SESSIONS_CACHE_FILE: &str = "remote-sessions-cache.json";
const EXT_CACHE_VERSION: u32 = 2;
const SESSIONS_CACHE_VERSION: u32 = 1;
const MAX_SESSION_CACHE_ENTRIES: usize = 64;

pub(crate) const LOCAL_EXT_STALE_SECS: i64 = 15;
pub(crate) const PEER_EXT_STALE_SECS: i64 = 30;
pub(crate) const PEER_SESSIONS_STALE_SECS: i64 = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CachedEntry {
    pub fingerprint: String,
    pub updated_at: i64,
    pub payload: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ExtensionsDiskCache {
    version: u32,
    local: Option<CachedEntry>,
    remote_local: Option<CachedEntry>,
    peers: BTreeMap<String, CachedEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SessionsDiskCache {
    version: u32,
    entries: BTreeMap<String, CachedEntry>,
}

struct ExtCacheMem {
    disk: ExtensionsDiskCache,
    verified_local_since_boot: bool,
    verified_remote_local_since_boot: bool,
    verified_peers_since_boot: HashSet<String>,
}

struct SessionsCacheMem {
    disk: SessionsDiskCache,
    verified_keys_since_boot: HashSet<String>,
}

type WslProbeEntry = (Instant, Vec<crate::usage_paths::WslDistroInfo>);

static EXT_STORE: OnceLock<RwLock<HashMap<PathBuf, ExtCacheMem>>> = OnceLock::new();
static SESS_STORE: OnceLock<RwLock<HashMap<PathBuf, SessionsCacheMem>>> = OnceLock::new();
static INFLIGHT: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static WSL_PROBE_CACHE: OnceLock<Mutex<Option<WslProbeEntry>>> = OnceLock::new();

fn now_unix_secs() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    )
    .unwrap_or(0)
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec(value) else {
        return;
    };
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = path.with_file_name(format!(
        ".{}.{stamp}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("cache")
    ));
    if fs::write(&tmp, &bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

fn load_ext_disk(data_dir: &Path) -> ExtensionsDiskCache {
    let path = data_dir.join(EXT_CACHE_FILE);
    let Ok(bytes) = fs::read(path) else {
        return ExtensionsDiskCache {
            version: EXT_CACHE_VERSION,
            ..ExtensionsDiskCache::default()
        };
    };
    match serde_json::from_slice::<ExtensionsDiskCache>(&bytes) {
        Ok(parsed) if parsed.version == EXT_CACHE_VERSION => parsed,
        _ => ExtensionsDiskCache {
            version: EXT_CACHE_VERSION,
            ..ExtensionsDiskCache::default()
        },
    }
}

fn load_sessions_disk(data_dir: &Path) -> SessionsDiskCache {
    let path = data_dir.join(SESSIONS_CACHE_FILE);
    let Ok(bytes) = fs::read(path) else {
        return SessionsDiskCache {
            version: SESSIONS_CACHE_VERSION,
            ..SessionsDiskCache::default()
        };
    };
    match serde_json::from_slice::<SessionsDiskCache>(&bytes) {
        Ok(parsed) if parsed.version == SESSIONS_CACHE_VERSION => parsed,
        _ => SessionsDiskCache {
            version: SESSIONS_CACHE_VERSION,
            ..SessionsDiskCache::default()
        },
    }
}

fn ext_store() -> &'static RwLock<HashMap<PathBuf, ExtCacheMem>> {
    EXT_STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn sess_store() -> &'static RwLock<HashMap<PathBuf, SessionsCacheMem>> {
    SESS_STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn ensure_ext_loaded(data_dir: &Path) {
    let has = ext_store()
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains_key(data_dir);
    if has {
        return;
    }
    let disk = load_ext_disk(data_dir);
    let mut guard = ext_store()
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard
        .entry(data_dir.to_path_buf())
        .or_insert_with(|| ExtCacheMem {
            disk,
            verified_local_since_boot: false,
            verified_remote_local_since_boot: false,
            verified_peers_since_boot: HashSet::new(),
        });
}

fn ensure_sess_loaded(data_dir: &Path) {
    let has = sess_store()
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains_key(data_dir);
    if has {
        return;
    }
    let disk = load_sessions_disk(data_dir);
    let mut guard = sess_store()
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard
        .entry(data_dir.to_path_buf())
        .or_insert_with(|| SessionsCacheMem {
            disk,
            verified_keys_since_boot: HashSet::new(),
        });
}

/// Acquire a deduplicated background refresh ticket; returns `None` if already in flight.
pub(crate) struct InflightGuard {
    key: String,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        let mut set = INFLIGHT
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        set.remove(&self.key);
    }
}

pub(crate) fn try_begin_refresh(key: impl Into<String>) -> Option<InflightGuard> {
    let key = key.into();
    let mut set = INFLIGHT
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if set.insert(key.clone()) {
        Some(InflightGuard { key })
    } else {
        None
    }
}

fn hash_path_meta(hasher: &mut Sha256, path: &Path) {
    hasher.update(path.to_string_lossy().as_bytes());
    match fs::metadata(path) {
        Ok(meta) => {
            hasher.update(b":1:");
            hasher.update(meta.len().to_le_bytes());
            if let Ok(mtime) = meta.modified()
                && let Ok(dur) = mtime.duration_since(UNIX_EPOCH)
            {
                hasher.update(dur.as_secs().to_le_bytes());
                hasher.update(dur.subsec_nanos().to_le_bytes());
            }
        }
        Err(_) => {
            hasher.update(b":0");
        }
    }
}

fn hash_dir_shallow(hasher: &mut Sha256, dir: &Path) {
    hash_path_meta(hasher, dir);
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    children.sort();
    for child in children.into_iter().take(256) {
        hash_path_meta(hasher, &child);
        let skill_md = child.join("SKILL.md");
        if skill_md.exists() {
            hash_path_meta(hasher, &skill_md);
        }
    }
}

/// Fast, non-parsing directory & config file `mtime` fingerprint for incremental scan skipping.
pub(crate) fn compute_local_fingerprint(roots: &ExtensionRoots) -> String {
    let mut h = Sha256::new();
    let home = &roots.home;

    // Global MCP config files
    for rel in [
        ".claude.json",
        ".codex/config.toml",
        ".gemini/settings.json",
        ".gemini/antigravity/mcp_config.json",
        ".kimi-code/mcp.json",
        ".kimi/mcp.json",
        ".dsh/mcp.json",
        ".omp/agent/mcp.json",
        ".pi/agent/mcp.json",
        ".zcode/mcp.json",
        ".cursor/mcp.json",
        ".grok/mcp.json",
        ".cc-switch/mcp.json",
        ".gemini/config/config.json",
    ] {
        hash_path_meta(&mut h, &home.join(rel));
    }

    // Global skill & plugin directories
    for rel in [
        ".agents/skills",
        ".cc-switch/skills",
        ".claude/skills",
        ".claude/commands",
        ".claude/plugins",
        ".codex/skills",
        ".gemini/skills",
        ".gemini/antigravity/skills",
        ".gemini/config/plugins",
        ".kimi-code/skills",
        ".kimi/skills",
        ".dsh/skills",
        ".omp/agent/skills",
        ".pi/agent/skills",
        ".zcode/skills",
        ".cursor/skills",
        ".cursor/commands",
        ".grok/skills",
        ".grok/commands",
    ] {
        hash_dir_shallow(&mut h, &home.join(rel));
    }

    // Authorized project MCP & skill directories
    for proj in &roots.authorized_projects {
        hash_path_meta(&mut h, &proj.join(".mcp.json"));
        hash_path_meta(&mut h, &proj.join(".cursor").join("mcp.json"));
        for rel in [
            ".agents/skills",
            ".claude/skills",
            ".claude/commands",
            ".codex/skills",
            ".gemini/skills",
            ".kimi-code/skills",
            ".dsh/skills",
            ".omp/agent/skills",
            ".zcode/skills",
            ".gemini/antigravity/skills",
            ".cursor/skills",
            ".cursor/commands",
            ".grok/skills",
            ".grok/commands",
            ".github/skills",
        ] {
            let p = proj.join(rel);
            if p.exists() {
                hash_dir_shallow(&mut h, &p);
            }
        }
    }

    hex::encode(h.finalize())
}

/// Read cached local extensions inventory (`(payload, needs_background_refresh)`).
pub(crate) fn read_local_cached(data_dir: &Path, remote_view: bool) -> Option<(Value, bool)> {
    ensure_ext_loaded(data_dir);
    let guard = ext_store()
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mem = guard.get(data_dir)?;
    let entry = if remote_view {
        mem.disk.remote_local.as_ref()?
    } else {
        mem.disk.local.as_ref()?
    };
    let verified = if remote_view {
        mem.verified_remote_local_since_boot
    } else {
        mem.verified_local_since_boot
    };
    let stale =
        !verified || now_unix_secs().saturating_sub(entry.updated_at) >= LOCAL_EXT_STALE_SECS;
    Some((entry.payload.clone(), stale))
}

/// Incremental scan: skips parsing when the directory fingerprint matches the cached snapshot.
pub(crate) fn refresh_local_incremental<F>(
    data_dir: &Path,
    roots: &ExtensionRoots,
    remote_view: bool,
    force: bool,
    scan_fn: F,
) -> Option<Value>
where
    F: FnOnce(&ExtensionRoots) -> ExtensionsInventory,
{
    ensure_ext_loaded(data_dir);
    let fp = compute_local_fingerprint(roots);
    if !force {
        let mut guard = ext_store()
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(mem) = guard.get_mut(data_dir) {
            let existing = if remote_view {
                mem.disk.remote_local.as_mut()
            } else {
                mem.disk.local.as_mut()
            };
            if let Some(entry) = existing
                && entry.fingerprint == fp
            {
                entry.updated_at = now_unix_secs();
                if remote_view {
                    mem.verified_remote_local_since_boot = true;
                } else {
                    mem.verified_local_since_boot = true;
                }
                return Some(entry.payload.clone());
            }
        }
    }

    let inv = scan_fn(roots);
    let payload = serde_json::to_value(&inv).ok()?;
    let entry = CachedEntry {
        fingerprint: fp,
        updated_at: now_unix_secs(),
        payload: payload.clone(),
    };
    let snapshot = {
        let mut guard = ext_store()
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mem = guard
            .entry(data_dir.to_path_buf())
            .or_insert_with(|| ExtCacheMem {
                disk: ExtensionsDiskCache {
                    version: EXT_CACHE_VERSION,
                    ..ExtensionsDiskCache::default()
                },
                verified_local_since_boot: false,
                verified_remote_local_since_boot: false,
                verified_peers_since_boot: HashSet::new(),
            });
        mem.disk.version = EXT_CACHE_VERSION;
        if remote_view {
            mem.disk.remote_local = Some(entry);
            mem.verified_remote_local_since_boot = true;
        } else {
            mem.disk.local = Some(entry);
            mem.verified_local_since_boot = true;
        }
        mem.disk.clone()
    };
    write_json_atomic(&data_dir.join(EXT_CACHE_FILE), &snapshot);
    Some(payload)
}

/// Drop cached local extensions after any MCP/Skills write mutation.
pub(crate) fn invalidate_local(data_dir: &Path) {
    ensure_ext_loaded(data_dir);
    let snapshot = {
        let mut guard = ext_store()
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(mem) = guard.get_mut(data_dir) else {
            return;
        };
        mem.disk.local = None;
        mem.disk.remote_local = None;
        mem.verified_local_since_boot = false;
        mem.verified_remote_local_since_boot = false;
        mem.disk.clone()
    };
    write_json_atomic(&data_dir.join(EXT_CACHE_FILE), &snapshot);
}

/// Read cached remote peer extensions (`(payload, needs_background_refresh)`).
pub(crate) fn read_peer_extensions(data_dir: &Path, device: &str) -> Option<(Value, bool)> {
    ensure_ext_loaded(data_dir);
    let guard = ext_store()
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mem = guard.get(data_dir)?;
    let entry = mem.disk.peers.get(device)?;
    let stale = !mem.verified_peers_since_boot.contains(device)
        || now_unix_secs().saturating_sub(entry.updated_at) >= PEER_EXT_STALE_SECS;
    Some((entry.payload.clone(), stale))
}

/// Persist remote peer extensions into memory and disk cache.
pub(crate) fn write_peer_extensions(data_dir: &Path, device: &str, payload: Value) {
    ensure_ext_loaded(data_dir);
    let snapshot = {
        let mut guard = ext_store()
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mem = guard
            .entry(data_dir.to_path_buf())
            .or_insert_with(|| ExtCacheMem {
                disk: ExtensionsDiskCache {
                    version: EXT_CACHE_VERSION,
                    ..ExtensionsDiskCache::default()
                },
                verified_local_since_boot: false,
                verified_remote_local_since_boot: false,
                verified_peers_since_boot: HashSet::new(),
            });
        mem.disk.version = EXT_CACHE_VERSION;
        mem.disk.peers.insert(
            device.to_owned(),
            CachedEntry {
                fingerprint: String::new(),
                updated_at: now_unix_secs(),
                payload,
            },
        );
        mem.verified_peers_since_boot.insert(device.to_owned());
        mem.disk.clone()
    };
    write_json_atomic(&data_dir.join(EXT_CACHE_FILE), &snapshot);
}

/// Read cached remote peer sessions response (`(payload, needs_background_refresh)`).
pub(crate) fn read_peer_sessions(data_dir: &Path, cache_key: &str) -> Option<(Value, bool)> {
    ensure_sess_loaded(data_dir);
    let guard = sess_store()
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mem = guard.get(data_dir)?;
    let entry = mem.disk.entries.get(cache_key)?;
    let stale = !mem.verified_keys_since_boot.contains(cache_key)
        || now_unix_secs().saturating_sub(entry.updated_at) >= PEER_SESSIONS_STALE_SECS;
    Some((entry.payload.clone(), stale))
}

/// Persist remote peer sessions response into memory and disk cache (bounded LRU by timestamp).
pub(crate) fn write_peer_sessions(data_dir: &Path, cache_key: &str, payload: Value) {
    ensure_sess_loaded(data_dir);
    let snapshot = {
        let mut guard = sess_store()
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mem = guard
            .entry(data_dir.to_path_buf())
            .or_insert_with(|| SessionsCacheMem {
                disk: SessionsDiskCache {
                    version: SESSIONS_CACHE_VERSION,
                    ..SessionsDiskCache::default()
                },
                verified_keys_since_boot: HashSet::new(),
            });
        mem.disk.version = SESSIONS_CACHE_VERSION;
        mem.disk.entries.insert(
            cache_key.to_owned(),
            CachedEntry {
                fingerprint: String::new(),
                updated_at: now_unix_secs(),
                payload,
            },
        );
        if mem.disk.entries.len() > MAX_SESSION_CACHE_ENTRIES {
            let mut order: Vec<(String, i64)> = mem
                .disk
                .entries
                .iter()
                .map(|(k, v)| (k.clone(), v.updated_at))
                .collect();
            order.sort_by_key(|(_, ts)| *ts);
            let remove = mem
                .disk
                .entries
                .len()
                .saturating_sub(MAX_SESSION_CACHE_ENTRIES);
            for (k, _) in order.into_iter().take(remove) {
                mem.disk.entries.remove(&k);
            }
        }
        mem.verified_keys_since_boot.insert(cache_key.to_owned());
        mem.disk.clone()
    };
    write_json_atomic(&data_dir.join(SESSIONS_CACHE_FILE), &snapshot);
}

/// Cached WSL distro probe (60s TTL) so `/api/extensions/devices` never spawns `wsl.exe` repeatedly.
pub(crate) fn cached_wsl_distros() -> Vec<crate::usage_paths::WslDistroInfo> {
    let cell = WSL_PROBE_CACHE.get_or_init(|| Mutex::new(None));
    {
        let guard = cell
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, list)) = guard.as_ref()
            && at.elapsed() < Duration::from_secs(60)
        {
            return list.clone();
        }
    }
    let probed = crate::usage_paths::probe_wsl_distros(&[]);
    let mut guard = cell
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = Some((Instant::now(), probed.clone()));
    probed
}
