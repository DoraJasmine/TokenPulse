use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use dm_collect::{Locations, SOURCES, Source};
use dm_core::Tool;

pub(super) fn sources(home: &Path) -> BTreeMap<Tool, Locations> {
    let auto_grok = env_path("DORAMONITOR_REWRITE_GROK_HOME")
        .or_else(|| env_path("GROK_HOME"))
        .is_none();
    let auto_ag = [
        "DORAMONITOR_REWRITE_ANTIGRAVITY_HOME",
        "ANTIGRAVITY_HOME",
        "ANTIGRAVITY_CLI_HOME",
    ]
    .iter()
    .all(|name| env_path(name).is_none());
    let wsl = if auto_grok || auto_ag {
        wsl_homes()
    } else {
        Vec::new()
    };
    SOURCES
        .iter()
        .map(|source| (source.tool, locations(source, home, &wsl)))
        .collect()
}

fn locations(source: &Source, home: &Path, wsl: &[PathBuf]) -> Locations {
    let explicit = env_path(source.override_env);
    let legacy = env_path(source.legacy_env);
    let default = || home.join(source.default_directory);
    match source.tool {
        Tool::Antigravity => {
            let mut homes = Vec::new();
            if let Some(path) = explicit {
                homes.push(path);
            } else {
                homes.extend(
                    [
                        env_path("ANTIGRAVITY_HOME"),
                        env_path("ANTIGRAVITY_CLI_HOME"),
                    ]
                    .into_iter()
                    .flatten(),
                );
                if homes.is_empty() {
                    add_antigravity(&mut homes, &legacy.unwrap_or_else(default), home);
                    for user in wsl {
                        add_antigravity(&mut homes, &user.join(".gemini"), user);
                    }
                }
            }
            Locations {
                homes,
                account_cache: None,
            }
        }
        Tool::Cursor => {
            let pinned = explicit.or(legacy);
            let homes = match pinned {
                Some(path) => vec![path],
                None => std::iter::once(default())
                    .chain(wsl.iter().map(|user| user.join(".grok")))
                    .collect(),
            };
            Locations {
                homes,
                account_cache: Some(
                    env_path("DORAMONITOR_REWRITE_CURSOR_CACHE")
                        .unwrap_or_else(|| home.join(".doramonitor/cursor-usage.json")),
                ),
            }
        }
        Tool::Omp => Locations::new(omp_home(home, explicit.or(legacy))),
        _ => Locations::new(explicit.or(legacy).unwrap_or_else(default)),
    }
}

fn omp_home(home: &Path, explicit: Option<PathBuf>) -> PathBuf {
    let allow_legacy = explicit.is_none();
    let primary = explicit.unwrap_or_else(|| {
        home.join(env_path("PI_CONFIG_DIR").unwrap_or_else(|| ".omp".into()))
            .join("agent")
    });
    if primary.join("sessions").is_dir() {
        return primary;
    }
    if let Some(xdg) = env_path("XDG_DATA_HOME").map(|dir| dir.join("omp")) {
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
fn wsl_homes() -> Vec<PathBuf> {
    Vec::new()
}

#[cfg(windows)]
fn wsl_homes() -> Vec<PathBuf> {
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
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.split_once("REG_SZ").map(|(_, name)| name.trim()))
        .filter(|name| {
            !name.is_empty()
                && !name.starts_with("docker-desktop")
                && !name.starts_with("rancher-desktop")
        })
        .flat_map(|name| {
            let root = PathBuf::from(format!(r"\\wsl.localhost\{name}"));
            std::iter::once(root.join("root"))
                .chain(child_directories(&root.join("home")))
                .filter(|path| path.is_dir())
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
