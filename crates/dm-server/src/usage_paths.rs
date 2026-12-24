use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use anyhow::{Context, Result, anyhow, ensure};
use dm_collect::{Locations, SOURCES, Source};
use dm_core::Tool;
use serde::{Deserialize, Serialize};

use crate::sync::Summary;
use crate::sync::peer_id;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WslDistroInfo {
    pub name: String,
    pub reachable: bool,
    pub readable_homes: Vec<String>,
    pub covered_by_peer: Option<String>,
    pub covered_by_peer_label: Option<String>,
    pub covered_tools: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct WslDeviceScope {
    pub id: String,
    pub distro: String,
    pub user_home: PathBuf,
    pub label: String,
    pub available: bool,
    pub covered_peer_id: Option<String>,
    pub covered_peer_label: Option<String>,
    pub covered_tools: BTreeSet<Tool>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct ConfigFile {
    data_dir: Option<PathBuf>,
    pricing_file: Option<PathBuf>,
    sources: BTreeMap<Tool, PathBuf>,
    cursor_cache: Option<PathBuf>,
    include_wsl: bool,
}

#[derive(Clone)]
pub(super) struct Settings {
    pub(super) data_dir: PathBuf,
    pub(super) pricing: PathBuf,
    home: PathBuf,
    source_dirs: BTreeMap<Tool, PathBuf>,
    cursor_cache: PathBuf,
    pub(super) include_wsl: bool,
}

const DEFAULT_DATA_DIR_NAME: &str = ".tokenpulse";
const LEGACY_REWRITE_DATA_DIR_NAME: &str = ".doramonitor-rewrite";

fn resolve_default_data_dir(home: &Path) -> PathBuf {
    let preferred = home.join(DEFAULT_DATA_DIR_NAME);
    let legacy = home.join(LEGACY_REWRITE_DATA_DIR_NAME);
    if !preferred.exists() && legacy.exists() {
        legacy
    } else {
        preferred
    }
}

/// Best-effort one-time atomic migration from legacy `~/.doramonitor-rewrite` to `~/.tokenpulse`.
///
/// Skips when explicit env overrides are configured, when `~/.tokenpulse` already exists,
/// or if the legacy directory is currently locked by another process.
pub(crate) fn migrate_legacy_data_dir() -> Option<(PathBuf, PathBuf)> {
    let home = dirs::home_dir()?;
    migrate_legacy_data_dir_with(&home, &env_path)
}

fn migrate_legacy_data_dir_with(
    home: &Path,
    env: &impl Fn(&str) -> Option<PathBuf>,
) -> Option<(PathBuf, PathBuf)> {
    if env("TOKENPULSE_DATA_DIR").is_some()
        || env("DORAMONITOR_REWRITE_DATA_DIR").is_some()
        || env("TOKENPULSE_CONFIG").is_some()
        || env("DORAMONITOR_REWRITE_CONFIG").is_some()
    {
        return None;
    }
    let preferred = home.join(DEFAULT_DATA_DIR_NAME);
    let legacy = home.join(LEGACY_REWRITE_DATA_DIR_NAME);
    if preferred.exists() || !legacy.exists() {
        return None;
    }
    match std::fs::rename(&legacy, &preferred) {
        Ok(()) => Some((legacy, preferred)),
        Err(_) => None,
    }
}

impl Settings {
    pub(super) fn load() -> Result<Self> {
        let home = dirs::home_dir().context("could not determine the user home directory")?;
        Self::load_with(home, &env_path)
    }

    fn load_with(home: PathBuf, env: &impl Fn(&str) -> Option<PathBuf>) -> Result<Self> {
        let env_data_dir =
            env("TOKENPULSE_DATA_DIR").or_else(|| env("DORAMONITOR_REWRITE_DATA_DIR"));
        let explicit = env("TOKENPULSE_CONFIG").or_else(|| env("DORAMONITOR_REWRITE_CONFIG"));
        let required = explicit.is_some();
        let default_dir = resolve_default_data_dir(&home);
        let config_path = explicit.unwrap_or_else(|| {
            env_data_dir.as_ref().map_or_else(
                || default_dir.join("config.json"),
                |dir| dir.join("config.json"),
            )
        });
        let mut config = read_config(&config_path, required)?;
        let resolve = |path: Option<PathBuf>, field| {
            path.map(|path| config_relative(path, &home, &config_path, field))
                .transpose()
        };
        let file_data_dir = resolve(config.data_dir, "dataDir")?;
        let file_pricing = resolve(config.pricing_file, "pricingFile")?;
        let file_cursor_cache = resolve(config.cursor_cache, "cursorCache")?;
        for (tool, dir) in &mut config.sources {
            *dir = config_relative(std::mem::take(dir), &home, &config_path, tool.id())?;
        }
        let data_dir = env_data_dir.or(file_data_dir).unwrap_or(default_dir);
        let pricing = env("TOKENPULSE_PRICING")
            .or_else(|| env("DORAMONITOR_REWRITE_PRICING"))
            .or(file_pricing)
            .unwrap_or_else(|| data_dir.join("pricing.json"));
        let cursor_cache = env("TOKENPULSE_CURSOR_CACHE")
            .or_else(|| env("DORAMONITOR_REWRITE_CURSOR_CACHE"))
            .or(file_cursor_cache)
            .unwrap_or_else(|| data_dir.join("cursor-usage.json"));
        let include_wsl = config.include_wsl
            || env_truthy(env, "TOKENPULSE_INCLUDE_WSL")
            || env_truthy(env, "DORAMONITOR_REWRITE_INCLUDE_WSL");
        Ok(Self {
            data_dir,
            pricing,
            home,
            source_dirs: config.sources,
            cursor_cache,
            include_wsl,
        })
    }

    pub(super) fn sources_with_wsl(
        &self,
        include_wsl: bool,
        selected_distros: &[String],
        skip_synced_distros: bool,
        peers: &[Arc<Summary>],
    ) -> BTreeMap<Tool, Locations> {
        let wsl_scopes = if include_wsl {
            wsl_device_scopes(selected_distros, peers)
        } else {
            Vec::new()
        };
        self.sources_with_scopes(include_wsl, &wsl_scopes, skip_synced_distros)
    }

    pub(super) fn sources_with_scopes(
        &self,
        include_wsl: bool,
        wsl_scopes: &[WslDeviceScope],
        skip_synced_distros: bool,
    ) -> BTreeMap<Tool, Locations> {
        SOURCES
            .iter()
            .map(|source| {
                (
                    source.tool,
                    self.locations_with_scopes(
                        source,
                        &env_path,
                        include_wsl,
                        wsl_scopes,
                        skip_synced_distros,
                    ),
                )
            })
            .collect()
    }

    #[cfg(test)]
    fn locations(
        &self,
        source: &Source,
        env: &impl Fn(&str) -> Option<PathBuf>,
        wsl_scopes: &[WslDeviceScope],
    ) -> Locations {
        self.locations_with_scopes(source, env, self.include_wsl, wsl_scopes, true)
    }

    fn locations_with_scopes(
        &self,
        source: &Source,
        env: &impl Fn(&str) -> Option<PathBuf>,
        include_wsl: bool,
        wsl_scopes: &[WslDeviceScope],
        skip_synced_distros: bool,
    ) -> Locations {
        let mut locations = env(source.override_env)
            .or_else(|| self.source_dirs.get(&source.tool).cloned())
            .map_or_else(
                || {
                    native_locations(
                        source,
                        &self.home,
                        env,
                        include_wsl,
                        wsl_scopes,
                        skip_synced_distros,
                    )
                },
                Locations::new,
            );
        if source.tool == Tool::Cursor {
            locations.account_cache = Some(self.cursor_cache.clone());
        }
        locations
    }
}

pub(super) fn wsl_device_id_for_home(distro: &str, user_home: &Path) -> (String, Option<String>) {
    for rel in [
        ".tokenpulse/device-id",
        ".doramonitor-rewrite/device-id",
        ".doramonitor/device-id",
    ] {
        if let Ok(id) = std::fs::read_to_string(user_home.join(rel)) {
            let id = id.trim();
            if !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            {
                return (format!("wsl:{distro}:{id}"), Some(id.to_owned()));
            }
        }
    }
    let normalized = format!(
        "{}\0{}",
        distro.to_ascii_lowercase(),
        user_home
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    );
    let hash = hex::encode(Sha256::digest(normalized.as_bytes()));
    (format!("wsl:{distro}:{}", &hash[..16]), None)
}

fn read_json_device_name(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let sync = value.get("sync")?;
    if !sync
        .get("enabled")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        return None;
    }
    sync.get("deviceName")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

fn wsl_sync_device_name(user_home: &Path) -> Option<String> {
    if let Some(name) = read_json_device_name(&user_home.join(".tokenpulse/app-settings.json")) {
        return Some(name);
    }
    if let Some(name) =
        read_json_device_name(&user_home.join(".doramonitor-rewrite/app-settings.json"))
    {
        return Some(name);
    }
    if let Some(name) = read_json_device_name(&user_home.join(".doramonitor/config.json")) {
        return Some(name);
    }
    let sync_state = std::fs::read_to_string(user_home.join(".doramonitor/sync.state")).ok()?;
    let state: serde_json::Value =
        serde_json::from_str(sync_state.trim_start_matches('\u{feff}')).ok()?;
    state
        .get("device")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

fn match_covered_peer(
    install_id: Option<&str>,
    sync_device_name: Option<&str>,
    peers: &[Arc<Summary>],
) -> Option<(String, String, BTreeSet<Tool>)> {
    for peer in peers {
        let id_match = install_id
            .zip(peer.device_id.as_deref())
            .is_some_and(|(a, b)| a == b);
        let name_match =
            sync_device_name.is_some_and(|name| peer.device.eq_ignore_ascii_case(name));
        if id_match || name_match {
            return Some((peer_id(peer), peer.device.clone(), peer.covered_tools()));
        }
    }
    None
}

pub(super) fn wsl_device_scopes_from_homes(
    homes: Vec<(String, PathBuf)>,
    peers: &[Arc<Summary>],
) -> Vec<WslDeviceScope> {
    let mut distro_counts: BTreeMap<String, usize> = BTreeMap::new();
    for (distro, _) in &homes {
        *distro_counts.entry(distro.clone()).or_default() += 1;
    }
    homes
        .into_iter()
        .map(|(distro, user_home)| {
            let (id, install_id) = wsl_device_id_for_home(&distro, &user_home);
            let sync_name = wsl_sync_device_name(&user_home);
            let (covered_peer_id, covered_peer_label, covered_tools) =
                match_covered_peer(install_id.as_deref(), sync_name.as_deref(), peers)
                    .map_or((None, None, BTreeSet::new()), |(pid, label, tools)| {
                        (Some(pid), Some(label), tools)
                    });
            let multi = distro_counts.get(&distro).copied().unwrap_or(1) > 1;
            let user_seg = user_home
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("user");
            let label = if multi {
                format!("WSL · {distro} ({user_seg})")
            } else {
                format!("WSL · {distro}")
            };
            WslDeviceScope {
                id,
                distro,
                user_home,
                label,
                available: true,
                covered_peer_id,
                covered_peer_label,
                covered_tools,
            }
        })
        .collect()
}

pub(super) fn wsl_device_scopes(
    selected_distros: &[String],
    peers: &[Arc<Summary>],
) -> Vec<WslDeviceScope> {
    wsl_device_scopes_from_homes(wsl_homes_filtered(selected_distros), peers)
}

fn read_config(path: &Path, required: bool) -> Result<ConfigFile> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound && !required => {
            return Ok(ConfigFile::default());
        }
        Err(error) => {
            return Err(error)
                .with_context(|| format!("could not read rewrite config {}", path.display()));
        }
    };
    let text = text.trim_start_matches('\u{feff}');
    ensure!(
        text.trim_start().starts_with('{'),
        "rewrite config {} must be a JSON object",
        path.display()
    );
    serde_json::from_str(text).map_err(|error| {
        // Serde's diagnostic can include the rejected JSON value.
        anyhow!(
            "invalid rewrite config {} at line {}, column {}",
            path.display(),
            error.line(),
            error.column()
        )
    })
}

fn config_relative(path: PathBuf, home: &Path, config_path: &Path, field: &str) -> Result<PathBuf> {
    ensure!(
        !path.to_string_lossy().trim().is_empty()
            && !path.as_os_str().as_encoded_bytes().contains(&0),
        "invalid path for {field} in rewrite config {}",
        config_path.display()
    );
    if let Ok(tail) = path.strip_prefix("~") {
        Ok(home.join(tail))
    } else if path.is_absolute() {
        Ok(path)
    } else {
        Ok(config_path.with_file_name(path))
    }
}

fn push_scoped_location(
    homes: &mut Vec<PathBuf>,
    device_ids: &mut Vec<String>,
    path: PathBuf,
    device: &str,
) {
    homes.push(path);
    device_ids.push(device.to_owned());
}

fn native_locations(
    source: &Source,
    home: &Path,
    env: &impl Fn(&str) -> Option<PathBuf>,
    include_wsl: bool,
    wsl_scopes: &[WslDeviceScope],
    skip_synced_distros: bool,
) -> Locations {
    let legacy = env(source.legacy_env);
    let default = || home.join(source.default_directory);
    let mut homes = Vec::new();
    let mut device_ids = Vec::new();
    let should_skip_wsl =
        |scope: &WslDeviceScope| skip_synced_distros && scope.covered_tools.contains(&source.tool);
    let push_wsl_kettu = |scope: &WslDeviceScope, h: &mut Vec<PathBuf>, d: &mut Vec<String>| {
        add_kettu_tool_roots(source, &scope.user_home, &scope.id, h, d);
    };
    match source.tool {
        Tool::Antigravity => {
            let explicit: Vec<_> = [env("ANTIGRAVITY_HOME"), env("ANTIGRAVITY_CLI_HOME")]
                .into_iter()
                .flatten()
                .collect();
            if explicit.is_empty() {
                let mut local_homes = Vec::new();
                add_antigravity(&mut local_homes, &legacy.unwrap_or_else(default), home);
                for root in local_homes {
                    push_scoped_location(&mut homes, &mut device_ids, root, "");
                }
                add_kettu_tool_roots(source, home, "", &mut homes, &mut device_ids);
                if include_wsl || env_truthy(env, "ANTIGRAVITY_INCLUDE_WSL") {
                    for scope in wsl_scopes.iter().filter(|s| !should_skip_wsl(s)) {
                        let mut wsl_roots = Vec::new();
                        add_antigravity(
                            &mut wsl_roots,
                            &scope.user_home.join(".gemini"),
                            &scope.user_home,
                        );
                        for root in wsl_roots {
                            push_scoped_location(&mut homes, &mut device_ids, root, &scope.id);
                        }
                        push_wsl_kettu(scope, &mut homes, &mut device_ids);
                    }
                }
            } else {
                for root in explicit {
                    push_scoped_location(&mut homes, &mut device_ids, root, "");
                }
            }
        }
        Tool::Cursor if legacy.is_none() => {
            push_scoped_location(&mut homes, &mut device_ids, default(), "");
            add_kettu_tool_roots(source, home, "", &mut homes, &mut device_ids);
            if include_wsl || env_truthy(env, "GROK_INCLUDE_WSL") {
                for scope in wsl_scopes.iter().filter(|s| !should_skip_wsl(s)) {
                    push_scoped_location(
                        &mut homes,
                        &mut device_ids,
                        scope.user_home.join(".grok"),
                        &scope.id,
                    );
                    push_wsl_kettu(scope, &mut homes, &mut device_ids);
                }
            }
        }
        Tool::Omp => {
            push_scoped_location(&mut homes, &mut device_ids, omp_home(home, legacy, env), "");
            add_kettu_tool_roots(source, home, "", &mut homes, &mut device_ids);
            if include_wsl {
                for scope in wsl_scopes.iter().filter(|s| !should_skip_wsl(s)) {
                    let cand = scope.user_home.join(".omp/agent");
                    if cand.join("sessions").is_dir() {
                        push_scoped_location(&mut homes, &mut device_ids, cand, &scope.id);
                    }
                    push_wsl_kettu(scope, &mut homes, &mut device_ids);
                }
            }
        }
        _ => {
            push_scoped_location(
                &mut homes,
                &mut device_ids,
                legacy.unwrap_or_else(default),
                "",
            );
            add_kettu_tool_roots(source, home, "", &mut homes, &mut device_ids);
            if include_wsl {
                for scope in wsl_scopes.iter().filter(|s| !should_skip_wsl(s)) {
                    let cand = scope.user_home.join(source.default_directory);
                    if cand.is_dir() {
                        push_scoped_location(&mut homes, &mut device_ids, cand, &scope.id);
                    }
                    push_wsl_kettu(scope, &mut homes, &mut device_ids);
                }
            }
        }
    }
    Locations {
        homes,
        account_cache: None,
        device_ids,
    }
}

fn env_truthy(env: &impl Fn(&str) -> Option<PathBuf>, name: &str) -> bool {
    env(name)
        .and_then(|value| value.to_str().map(str::to_ascii_lowercase))
        .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
}

fn omp_home(
    home: &Path,
    explicit: Option<PathBuf>,
    env: &impl Fn(&str) -> Option<PathBuf>,
) -> PathBuf {
    let allow_legacy = explicit.is_none();
    let primary = explicit.unwrap_or_else(|| {
        home.join(env("PI_CONFIG_DIR").unwrap_or_else(|| ".omp".into()))
            .join("agent")
    });
    if primary.join("sessions").is_dir() {
        return primary;
    }
    if let Some(xdg) = env("XDG_DATA_HOME").map(|dir| dir.join("omp")) {
        if xdg.join("sessions").is_dir() {
            return xdg;
        }
    }
    let legacy = home.join(".pi/agent");
    if allow_legacy && legacy.join("sessions").is_dir() {
        legacy
    } else {
        primary
    }
}

fn add_antigravity(out: &mut Vec<PathBuf>, gemini: &Path, home: &Path) {
    out.extend([
        gemini.join("antigravity"),
        gemini.join("antigravity-cli"),
        home.join(".orca/agy-sessions"),
    ]);
}

/// Discovers per-agent sandbox homes created by Kettu under `<user_home>/.kettu/agents/<agent>`.
fn add_kettu_tool_roots(
    source: &Source,
    user_home: &Path,
    device_id: &str,
    homes: &mut Vec<PathBuf>,
    device_ids: &mut Vec<String>,
) {
    for agent_home in child_directories(&user_home.join(".kettu").join("agents")) {
        if source.tool == Tool::Antigravity {
            let gemini = agent_home.join(".gemini");
            for cand in [gemini.join("antigravity"), gemini.join("antigravity-cli")] {
                if cand.is_dir() && !homes.contains(&cand) {
                    push_scoped_location(homes, device_ids, cand, device_id);
                }
            }
        } else {
            let cand = agent_home.join(source.default_directory);
            if cand.is_dir() && !homes.contains(&cand) {
                push_scoped_location(homes, device_ids, cand, device_id);
            }
        }
    }
}

fn child_directories(parent: &Path) -> Vec<PathBuf> {
    let Ok(entries) = parent.read_dir() else {
        return Vec::new();
    };
    let mut dirs: Vec<_> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect();
    dirs.sort_unstable();
    dirs
}

/// Candidate paths for Kettu's desktop `settings.json` on the current platform.
fn kettu_settings_paths() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            out.push(PathBuf::from(appdata).join("Kettu").join("settings.json"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            out.push(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("Kettu")
                    .join("settings.json"),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            out.push(PathBuf::from(xdg).join("Kettu").join("settings.json"));
        } else if let Some(home) = std::env::var_os("HOME") {
            out.push(
                PathBuf::from(home)
                    .join(".config")
                    .join("Kettu")
                    .join("settings.json"),
            );
        }
    }
    out
}

#[derive(Default)]
struct KettuLabelsCache {
    stamp: Vec<(PathBuf, Option<(u64, u128)>)>,
    labels: BTreeMap<String, String>,
}

fn file_stamp(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Some((meta.len(), modified))
}

/// Read custom display names for Kettu sandboxed agents from Kettu's local `settings.json`
/// (`addedAgents: [{ id, name, configDir }]`), keyed by sandbox slug (e.g. `antigravity~agent`).
/// Cached by `(path, size, mtime)` so hot request paths avoid redundant disk reads and JSON parses.
pub(crate) fn kettu_agent_labels() -> BTreeMap<String, String> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<KettuLabelsCache>> =
        std::sync::OnceLock::new();
    let paths = kettu_settings_paths();
    let stamp: Vec<(PathBuf, Option<(u64, u128)>)> = paths
        .iter()
        .map(|path| (path.clone(), file_stamp(path)))
        .collect();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(KettuLabelsCache::default()));
    if let Ok(guard) = cache.lock()
        && guard.stamp == stamp
    {
        return guard.labels.clone();
    }

    let mut labels = BTreeMap::new();
    for path in &paths {
        let Ok(raw) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(doc) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(added) = doc.get("addedAgents").and_then(serde_json::Value::as_array) else {
            continue;
        };
        for item in added {
            let Some(name) = item
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(id) = item
                .get("id")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| dm_core::is_valid_kettu_slug(s))
            {
                labels
                    .entry(id.to_owned())
                    .or_insert_with(|| name.to_owned());
            }
            if let Some(dir) = item
                .get("configDir")
                .and_then(serde_json::Value::as_str)
                .and_then(dm_core::kettu_slug_from_path)
            {
                labels
                    .entry(dir.to_owned())
                    .or_insert_with(|| name.to_owned());
            }
        }
    }
    if let Ok(mut guard) = cache.lock() {
        guard.stamp = stamp;
        guard.labels.clone_from(&labels);
    }
    labels
}

pub(crate) struct SplitSourceRoots {
    pub native: BTreeMap<Tool, Vec<String>>,
    pub sandboxes: BTreeMap<String, (Tool, Vec<String>)>,
}

/// Partition `source_roots` into native base-tool roots and per-sandbox Kettu tool roots.
pub(crate) fn split_source_roots_by_kettu(
    source_roots: &BTreeMap<Tool, Vec<String>>,
) -> SplitSourceRoots {
    let mut native: BTreeMap<Tool, Vec<String>> = BTreeMap::new();
    let mut sandboxes: BTreeMap<String, (Tool, Vec<String>)> = BTreeMap::new();
    for (&tool, roots) in source_roots {
        for root in roots {
            if let Some(slug) = dm_core::kettu_slug_from_path(root) {
                let key = dm_core::format_tool_key(tool, Some(slug));
                sandboxes
                    .entry(key)
                    .or_insert_with(|| (tool, Vec::new()))
                    .1
                    .push(root.clone());
            } else {
                native.entry(tool).or_default().push(root.clone());
            }
        }
    }
    SplitSourceRoots { native, sandboxes }
}

/// Resolve the display label for any tool key (`antigravity` or `antigravity@kettu:antigravity~agent`).
/// Priority:
/// 1. Native tool -> `base.label()`
/// 2. Kettu sandbox -> custom name from Kettu `settings.json` (e.g. `学生号`)
/// 3. Fallback -> `dm_core::default_kettu_tool_label(base, slug)` (`Antigravity · agent`, `antigravity2`, `kimi2`).
pub(crate) fn display_tool_label(
    tool_key: &str,
    kettu_labels: &BTreeMap<String, String>,
) -> String {
    match dm_core::parse_tool_key(tool_key) {
        Some((base, Some(slug))) => kettu_labels
            .get(slug)
            .cloned()
            .unwrap_or_else(|| dm_core::default_kettu_tool_label(base, slug)),
        Some((base, None)) => base.label().to_owned(),
        None => tool_key.to_owned(),
    }
}

/// Extract distinct Kettu sandbox tool keys present across discovered `source_roots`.
pub(crate) fn kettu_tool_keys_from_roots(
    source_roots: &BTreeMap<Tool, Vec<String>>,
) -> Vec<(Tool, String)> {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for (&tool, roots) in source_roots {
        for root in roots {
            if let Some(slug) = dm_core::kettu_slug_from_path(root) {
                let key = dm_core::format_tool_key(tool, Some(slug));
                if seen.insert(key.clone()) {
                    out.push((tool, key));
                }
            }
        }
    }
    out
}

#[cfg(not(windows))]
pub(crate) fn probe_wsl_distros(peers: &[Arc<Summary>]) -> Vec<WslDistroInfo> {
    let _ = peers;
    Vec::new()
}

#[cfg(not(windows))]
fn wsl_homes_filtered(_selected: &[String]) -> Vec<(String, PathBuf)> {
    Vec::new()
}

#[cfg(windows)]
fn registered_wsl_distro_names() -> Vec<String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    // Query the registration, never run a command inside a distro.
    let Ok(output) = Command::new("reg.exe")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss",
            "/s",
            "/v",
            "DistributionName",
        ])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let mut names: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.split_once("REG_SZ").map(|(_, name)| name.trim()))
        .filter(|name| {
            !name.is_empty()
                && !name.starts_with("docker-desktop")
                && !name.starts_with("rancher-desktop")
        })
        .map(str::to_owned)
        .collect();
    names.sort();
    names.dedup();
    names
}

#[cfg(windows)]
fn readable_distro_homes(name: &str) -> Vec<PathBuf> {
    let root = PathBuf::from(format!(r"\\wsl.localhost\{name}"));
    std::iter::once(root.join("root"))
        .chain(child_directories(&root.join("home")))
        .filter(|path| path.read_dir().is_ok())
        .collect()
}

#[cfg(windows)]
pub(crate) fn probe_wsl_distros(peers: &[Arc<Summary>]) -> Vec<WslDistroInfo> {
    registered_wsl_distro_names()
        .into_iter()
        .map(|name| {
            let homes = readable_distro_homes(&name);
            let scopes = wsl_device_scopes_from_homes(
                homes.iter().cloned().map(|h| (name.clone(), h)).collect(),
                peers,
            );
            let covered_by_peer = scopes.iter().find_map(|s| s.covered_peer_id.clone());
            let covered_by_peer_label = scopes.iter().find_map(|s| s.covered_peer_label.clone());
            let mut covered_tools: Vec<String> = scopes
                .iter()
                .flat_map(|s| s.covered_tools.iter().map(|t| t.id().to_owned()))
                .collect();
            covered_tools.sort();
            covered_tools.dedup();
            WslDistroInfo {
                name,
                reachable: !homes.is_empty(),
                readable_homes: homes.into_iter().map(|p| p.display().to_string()).collect(),
                covered_by_peer,
                covered_by_peer_label,
                covered_tools,
            }
        })
        .collect()
}

#[cfg(windows)]
fn wsl_homes_filtered(selected: &[String]) -> Vec<(String, PathBuf)> {
    registered_wsl_distro_names()
        .into_iter()
        .filter(|name| selected.is_empty() || selected.iter().any(|s| s.eq_ignore_ascii_case(name)))
        .flat_map(|name| {
            readable_distro_homes(&name)
                .into_iter()
                .map(move |home| (name.clone(), home))
        })
        .collect()
}

pub(super) fn env_path(name: &str) -> Option<PathBuf> {
    let value = std::env::var_os(name)?;
    let value = value
        .to_str()
        .map_or(value.as_os_str(), |text| std::ffi::OsStr::new(text.trim()));
    let path = PathBuf::from(value);
    if path.as_os_str().is_empty() {
        return None;
    }
    if let Ok(tail) = path.strip_prefix("~") {
        return dirs::home_dir().map(|home| home.join(tail));
    }
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_paths_use_config_directory_and_rewrite_environment_wins() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path();
        let config_dir = root.join("env-data");
        std::fs::create_dir(&config_dir)?;
        std::fs::write(
            config_dir.join("config.json"),
            r#"{
                "dataDir": "file-data",
                "pricingFile": "prices/custom.json",
                "sources": {"codex": "logs", "cursor": "~/grok"},
                "cursorCache": "cache/account.json"
            }"#,
        )?;
        let env = |name: &str| match name {
            "DORAMONITOR_REWRITE_DATA_DIR" => Some(config_dir.clone()),
            "CODEX_HOME" => Some(root.join("native-codex")),
            "GROK_HOME" => Some(root.join("native-grok")),
            _ => None,
        };
        let settings = Settings::load_with(root.to_owned(), &env)?;
        assert_eq!(settings.data_dir, config_dir);
        assert_eq!(settings.pricing, config_dir.join("prices/custom.json"));
        let [codex, cursor] = [Tool::Codex, Tool::Cursor].map(|tool| {
            SOURCES
                .iter()
                .find(|source| source.tool == tool)
                .expect("registered source")
        });
        assert_eq!(
            settings.locations(codex, &env, &[]).homes,
            [config_dir.join("logs")]
        );
        let cursor_locations = settings.locations(cursor, &env, &[]);
        assert_eq!(cursor_locations.homes, [root.join("grok")]);
        assert_eq!(
            cursor_locations.account_cache,
            Some(config_dir.join("cache/account.json"))
        );

        let overrides = |name: &str| match name {
            "DORAMONITOR_REWRITE_CODEX_HOME" => Some(root.join("rewrite-codex")),
            "DORAMONITOR_REWRITE_PRICING" => Some(root.join("rewrite-pricing.json")),
            "DORAMONITOR_REWRITE_CURSOR_CACHE" => Some(root.join("rewrite-cache.json")),
            _ => env(name),
        };
        let settings = Settings::load_with(root.to_owned(), &overrides)?;
        assert_eq!(settings.pricing, root.join("rewrite-pricing.json"));
        assert_eq!(settings.cursor_cache, root.join("rewrite-cache.json"));
        assert_eq!(
            settings.locations(codex, &overrides, &[]).homes,
            [root.join("rewrite-codex")]
        );
        Ok(())
    }

    #[test]
    fn wsl_scopes_assign_same_device_id_across_tools_and_dedup_covered_sources() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let local_home = dir.path().join("win-home");
        let wsl_home = dir.path().join("wsl-ubuntu-home");
        std::fs::create_dir_all(wsl_home.join(".codex"))?;
        std::fs::create_dir_all(wsl_home.join(".kimi-code"))?;
        std::fs::create_dir_all(wsl_home.join(".doramonitor-rewrite"))?;
        std::fs::write(
            wsl_home.join(".doramonitor-rewrite/device-id"),
            "ubuntu-install-1\n",
        )?;
        std::fs::write(
            wsl_home.join(".doramonitor-rewrite/app-settings.json"),
            r#"{"sync":{"enabled":true,"deviceName":"wsl-ubuntu"}}"#,
        )?;

        let peer_json = serde_json::json!({
            "version": 7,
            "device": "wsl-ubuntu",
            "deviceId": "ubuntu-install-1",
            "days": {
                "2026-12-10": {
                    "codex": { "gpt-5": { "i": 10, "o": 5 } }
                }
            }
        });
        let peer: Arc<Summary> = serde_json::from_value(peer_json)?;
        let scopes =
            wsl_device_scopes_from_homes(vec![("Ubuntu".to_owned(), wsl_home.clone())], &[peer]);
        assert_eq!(scopes.len(), 1);
        assert_eq!(scopes[0].id, "wsl:Ubuntu:ubuntu-install-1");
        assert!(scopes[0].covered_peer_id.is_some());
        assert!(scopes[0].covered_tools.contains(&Tool::Codex));
        assert!(!scopes[0].covered_tools.contains(&Tool::KimiCode));

        let settings = Settings::load_with(local_home.clone(), &|_| None)?;
        let deduped = settings.sources_with_scopes(true, &scopes, true);
        // Codex in WSL is covered by peer, so only local Codex root remains.
        assert_eq!(deduped[&Tool::Codex].homes, vec![local_home.join(".codex")]);
        assert_eq!(deduped[&Tool::Codex].device_ids, vec![String::new()]);
        // Kimi Code in WSL is NOT covered by peer, so both local and WSL Kimi roots remain.
        assert_eq!(
            deduped[&Tool::KimiCode].homes,
            vec![local_home.join(".kimi-code"), wsl_home.join(".kimi-code")]
        );
        assert_eq!(
            deduped[&Tool::KimiCode].device_ids,
            vec![String::new(), "wsl:Ubuntu:ubuntu-install-1".to_owned()]
        );

        // When skip_synced_distros is disabled, covered WSL Codex is included again.
        let unskipped = settings.sources_with_scopes(true, &scopes, false);
        assert_eq!(
            unskipped[&Tool::Codex].homes,
            vec![local_home.join(".codex"), wsl_home.join(".codex")]
        );
        assert_eq!(
            unskipped[&Tool::Codex].device_ids,
            vec![String::new(), "wsl:Ubuntu:ubuntu-install-1".to_owned()]
        );

        // Without device-id file, fallback hash uses (distro, user_home), stable across tools.
        let fallback_home = dir.path().join("wsl-debian-home");
        std::fs::create_dir_all(&fallback_home)?;
        let (id1, raw1) = wsl_device_id_for_home("Debian", &fallback_home);
        let (id2, raw2) = wsl_device_id_for_home("Debian", &fallback_home);
        assert!(raw1.is_none() && raw2.is_none());
        assert_eq!(id1, id2);
        assert!(id1.starts_with("wsl:Debian:"));
        Ok(())
    }

    #[test]
    fn explicit_config_is_required_and_data_dir_sets_file_defaults() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path();
        let settings = Settings::load_with(root.to_owned(), &|_| None)?;
        assert_eq!(settings.data_dir, root.join(".tokenpulse"));

        let path = root.join("settings.json");
        let env = |name: &str| (name == "DORAMONITOR_REWRITE_CONFIG").then(|| path.clone());
        let Err(error) = Settings::load_with(root.to_owned(), &env) else {
            panic!("explicit config should not allow a missing file");
        };
        assert!(error.to_string().contains(&*path.to_string_lossy()));

        std::fs::write(&path, r#"{"dataDir":"usage"}"#)?;
        let settings = Settings::load_with(root.to_owned(), &env)?;
        assert_eq!(settings.data_dir, root.join("usage"));
        assert_eq!(settings.pricing, root.join("usage/pricing.json"));
        assert_eq!(settings.cursor_cache, root.join("usage/cursor-usage.json"));
        Ok(())
    }

    #[test]
    fn legacy_rewrite_dir_falls_back_and_migrates_atomically_to_tokenpulse() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path();
        let legacy = root.join(".doramonitor-rewrite");
        std::fs::create_dir_all(&legacy)?;
        std::fs::write(legacy.join("device-id"), "dev-123\n")?;

        // Before migration, existing legacy directory is preserved as fallback.
        let before = Settings::load_with(root.to_owned(), &|_| None)?;
        assert_eq!(before.data_dir, legacy);

        // Migration renames `.doramonitor-rewrite` -> `.tokenpulse`.
        let migrated = migrate_legacy_data_dir_with(root, &|_| None);
        assert_eq!(migrated, Some((legacy.clone(), root.join(".tokenpulse"))));
        assert!(!legacy.exists());
        assert_eq!(
            std::fs::read_to_string(root.join(".tokenpulse/device-id"))?,
            "dev-123\n"
        );

        let after = Settings::load_with(root.to_owned(), &|_| None)?;
        assert_eq!(after.data_dir, root.join(".tokenpulse"));
        Ok(())
    }

    #[test]
    fn invalid_config_reports_path_without_json_values() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path();
        let path = root.join("settings.json");
        std::fs::write(
            &path,
            r#"{"sources":{"private-unknown-source":"directory"}}"#,
        )?;
        let env = |name: &str| (name == "DORAMONITOR_REWRITE_CONFIG").then(|| path.clone());
        let Err(error) = Settings::load_with(root.to_owned(), &env) else {
            panic!("config should reject unknown source IDs");
        };
        let diagnostic = format!("{error:#}");
        assert!(diagnostic.contains(&*path.to_string_lossy()));
        assert!(!diagnostic.contains("private-unknown-source"));
        Ok(())
    }

    #[test]
    fn discovers_kettu_sandbox_agent_homes_for_local_and_wsl_scopes() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path();
        let agy_sandbox = root.join(".kettu/agents/antigravity~agent/.gemini/antigravity-cli");
        let codex_sandbox = root.join(".kettu/agents/codex~agent/.codex");
        let wsl_home = root.join("wsl-home");
        let wsl_agy_sandbox = wsl_home.join(".kettu/agents/agy-wsl/.gemini/antigravity");
        std::fs::create_dir_all(&agy_sandbox)?;
        std::fs::create_dir_all(&codex_sandbox)?;
        std::fs::create_dir_all(&wsl_agy_sandbox)?;

        let wsl_scope = WslDeviceScope {
            id: "wsl:Ubuntu:test".to_owned(),
            distro: "Ubuntu".to_owned(),
            user_home: wsl_home,
            label: "WSL · Ubuntu".to_owned(),
            available: true,
            covered_peer_id: None,
            covered_peer_label: None,
            covered_tools: BTreeSet::new(),
        };
        let agy = SOURCES
            .iter()
            .find(|s| s.tool == Tool::Antigravity)
            .expect("antigravity source");
        let codex = SOURCES
            .iter()
            .find(|s| s.tool == Tool::Codex)
            .expect("codex source");

        let agy_locs = native_locations(agy, root, &|_| None, true, &[wsl_scope], true);
        assert!(agy_locs.homes.contains(&agy_sandbox));
        assert!(agy_locs.homes.contains(&wsl_agy_sandbox));
        let local_idx = agy_locs
            .homes
            .iter()
            .position(|p| p == &agy_sandbox)
            .expect("local kettu antigravity root");
        assert_eq!(agy_locs.device_ids[local_idx], "");
        let wsl_idx = agy_locs
            .homes
            .iter()
            .position(|p| p == &wsl_agy_sandbox)
            .expect("wsl kettu antigravity root");
        assert_eq!(agy_locs.device_ids[wsl_idx], "wsl:Ubuntu:test");
        assert!(
            !agy_locs
                .homes
                .contains(&root.join(".kettu/agents/codex~agent/.gemini/antigravity-cli"))
        );

        let codex_locs = native_locations(codex, root, &|_| None, false, &[], true);
        assert!(codex_locs.homes.contains(&codex_sandbox));
        assert!(
            !codex_locs
                .homes
                .contains(&root.join(".kettu/agents/antigravity~agent/.codex"))
        );
        Ok(())
    }
}
