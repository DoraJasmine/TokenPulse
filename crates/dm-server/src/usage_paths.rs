use std::cell::OnceCell;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use anyhow::{Context, Result, anyhow, ensure};
use dm_collect::{Locations, SOURCES, Source};
use dm_core::Tool;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WslDistroInfo {
    pub name: String,
    pub reachable: bool,
    pub readable_homes: Vec<String>,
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

impl Settings {
    pub(super) fn load() -> Result<Self> {
        let home = dirs::home_dir().context("could not determine the user home directory")?;
        Self::load_with(home, &env_path)
    }

    fn load_with(home: PathBuf, env: &impl Fn(&str) -> Option<PathBuf>) -> Result<Self> {
        let env_data_dir = env("DORAMONITOR_REWRITE_DATA_DIR");
        let explicit = env("DORAMONITOR_REWRITE_CONFIG");
        let required = explicit.is_some();
        let config_path = explicit.unwrap_or_else(|| {
            env_data_dir.as_ref().map_or_else(
                || home.join(".doramonitor-rewrite/config.json"),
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
        let data_dir = env_data_dir
            .or(file_data_dir)
            .unwrap_or_else(|| home.join(".doramonitor-rewrite"));
        let pricing = env("DORAMONITOR_REWRITE_PRICING")
            .or(file_pricing)
            .unwrap_or_else(|| data_dir.join("pricing.json"));
        let cursor_cache = env("DORAMONITOR_REWRITE_CURSOR_CACHE")
            .or(file_cursor_cache)
            .unwrap_or_else(|| data_dir.join("cursor-usage.json"));
        let include_wsl = config.include_wsl || env_truthy(env, "DORAMONITOR_REWRITE_INCLUDE_WSL");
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
    ) -> BTreeMap<Tool, Locations> {
        let wsl = OnceCell::new();
        SOURCES
            .iter()
            .map(|source| {
                (
                    source.tool,
                    self.locations_with_wsl(source, &env_path, &wsl, include_wsl, selected_distros),
                )
            })
            .collect()
    }

    #[cfg(test)]
    fn locations(
        &self,
        source: &Source,
        env: &impl Fn(&str) -> Option<PathBuf>,
        wsl: &OnceCell<Vec<PathBuf>>,
    ) -> Locations {
        self.locations_with_wsl(source, env, wsl, self.include_wsl, &[])
    }

    fn locations_with_wsl(
        &self,
        source: &Source,
        env: &impl Fn(&str) -> Option<PathBuf>,
        wsl: &OnceCell<Vec<PathBuf>>,
        include_wsl: bool,
        selected_distros: &[String],
    ) -> Locations {
        let mut locations = env(source.override_env)
            .or_else(|| self.source_dirs.get(&source.tool).cloned())
            .map_or_else(
                || native_locations(source, &self.home, env, wsl, include_wsl, selected_distros),
                Locations::new,
            );
        if source.tool == Tool::Cursor {
            locations.account_cache = Some(self.cursor_cache.clone());
        }
        if include_wsl {
            locations.device_ids = locations
                .homes
                .iter()
                .map(|path| {
                    if is_wsl_path(path) {
                        wsl_device_id(path)
                    } else {
                        String::new()
                    }
                })
                .collect();
        }
        locations
    }
}

fn is_wsl_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    raw.starts_with(r"\\wsl.localhost\") || raw.starts_with(r"\\wsl$\")
}

pub(super) fn wsl_device_id(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let mut segments = raw.trim_start_matches('\\').split(['\\', '/']);
    let distro = segments.nth(1).unwrap_or("unknown");
    let install_id = path.join(".doramonitor/device-id");
    if let Ok(id) = std::fs::read_to_string(install_id) {
        let id = id.trim();
        if !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return format!("wsl:{distro}:{id}");
        }
    }
    // No DoraMonitor install id: use a deterministic host-local WSL source id.
    // This is deliberately a source identity, not a remote peer's install id.
    format!(
        "wsl:{distro}:{}",
        hex::encode(Sha256::digest(raw.as_bytes()))[..16].to_owned()
    )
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

fn native_locations(
    source: &Source,
    home: &Path,
    env: &impl Fn(&str) -> Option<PathBuf>,
    wsl: &OnceCell<Vec<PathBuf>>,
    include_wsl: bool,
    selected_distros: &[String],
) -> Locations {
    let legacy = env(source.legacy_env);
    let default = || home.join(source.default_directory);
    let get_wsl = || wsl.get_or_init(|| wsl_homes_filtered(selected_distros));
    match source.tool {
        Tool::Antigravity => {
            let mut homes: Vec<_> = [env("ANTIGRAVITY_HOME"), env("ANTIGRAVITY_CLI_HOME")]
                .into_iter()
                .flatten()
                .collect();
            if homes.is_empty() {
                add_antigravity(&mut homes, &legacy.unwrap_or_else(default), home);
                if include_wsl || env_truthy(env, "ANTIGRAVITY_INCLUDE_WSL") {
                    for user in get_wsl() {
                        add_antigravity(&mut homes, &user.join(".gemini"), user);
                    }
                }
            }
            Locations {
                device_ids: vec![String::new(); homes.len()],
                homes,
                account_cache: None,
            }
        }
        Tool::Cursor if legacy.is_none() => {
            let mut homes = vec![default()];
            if include_wsl || env_truthy(env, "GROK_INCLUDE_WSL") {
                homes.extend(get_wsl().iter().map(|user| user.join(".grok")));
            }
            Locations {
                device_ids: vec![String::new(); homes.len()],
                homes,
                account_cache: None,
            }
        }
        Tool::Omp => {
            let mut homes = vec![omp_home(home, legacy, env)];
            if include_wsl {
                for user in get_wsl() {
                    let cand = user.join(".omp/agent");
                    if cand.join("sessions").is_dir() {
                        homes.push(cand);
                    }
                }
            }
            Locations {
                device_ids: vec![String::new(); homes.len()],
                homes,
                account_cache: None,
            }
        }
        _ => {
            let mut homes = vec![legacy.unwrap_or_else(default)];
            if include_wsl {
                for user in get_wsl() {
                    let cand = user.join(source.default_directory);
                    if cand.is_dir() {
                        homes.push(cand);
                    }
                }
            }
            Locations {
                device_ids: vec![String::new(); homes.len()],
                homes,
                account_cache: None,
            }
        }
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
    out.extend([gemini.join("antigravity"), gemini.join("antigravity-cli")]);
    out.extend(child_directories(&home.join(".orca/agy-sessions")));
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

#[cfg(not(windows))]
pub(super) fn probe_wsl_distros() -> Vec<WslDistroInfo> {
    Vec::new()
}

#[cfg(not(windows))]
fn wsl_homes_filtered(_selected: &[String]) -> Vec<PathBuf> {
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
pub(super) fn probe_wsl_distros() -> Vec<WslDistroInfo> {
    registered_wsl_distro_names()
        .into_iter()
        .map(|name| {
            let homes = readable_distro_homes(&name);
            WslDistroInfo {
                name,
                reachable: !homes.is_empty(),
                readable_homes: homes.into_iter().map(|p| p.display().to_string()).collect(),
            }
        })
        .collect()
}

#[cfg(windows)]
fn wsl_homes_filtered(selected: &[String]) -> Vec<PathBuf> {
    registered_wsl_distro_names()
        .into_iter()
        .filter(|name| selected.is_empty() || selected.iter().any(|s| s.eq_ignore_ascii_case(name)))
        .flat_map(|name| readable_distro_homes(&name))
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
        let wsl = OnceCell::new();
        assert_eq!(
            settings.locations(codex, &env, &wsl).homes,
            [config_dir.join("logs")]
        );
        let cursor_locations = settings.locations(cursor, &env, &wsl);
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
            settings.locations(codex, &overrides, &wsl).homes,
            [root.join("rewrite-codex")]
        );
        Ok(())
    }

    #[test]
    fn explicit_config_is_required_and_data_dir_sets_file_defaults() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path();
        let settings = Settings::load_with(root.to_owned(), &|_| None)?;
        assert_eq!(settings.data_dir, root.join(".doramonitor-rewrite"));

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
}
