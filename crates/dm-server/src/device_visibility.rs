//! Read-side device identities. Collection and sync always retain the unfiltered cache.
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::app_settings::AppSettings;
use crate::sync::{PeerCache, Summary, manifest, peer_id};
use crate::usage_paths::WslDeviceScope;

#[derive(Default)]
pub(crate) struct DeviceVisibility {
    aliases: BTreeMap<String, String>,
    hidden: BTreeSet<String>,
    choices: BTreeMap<String, String>,
    covered: BTreeSet<String>,
    pub recorded: Vec<String>,
    pub scopes: Vec<WslDeviceScope>,
    pub summaries: Arc<[Arc<Summary>]>,
}

fn wsl_key(device: &str) -> Option<String> {
    let distro = device.strip_prefix("wsl:")?.split(':').next()?;
    Some(format!("wsl:{}", distro.to_ascii_lowercase()))
}

impl DeviceVisibility {
    pub fn load(
        app: &AppSettings,
        dir: &Path,
        cache: Option<&PeerCache>,
        recorded: Vec<String>,
        scopes: Vec<WslDeviceScope>,
    ) -> Self {
        let mut view = Self {
            recorded,
            scopes,
            ..Self::default()
        };
        for peer in &app.sync.session_peers {
            view.add_peer(&peer.device, None);
        }
        for mf in manifest::load_cached(dir).manifests {
            view.add_peer(&mf.device, Some(&mf.device_id));
        }
        if let Some(cache) = cache {
            for summary in cache
                .directory_snapshot(&app.sync)
                .iter()
                .chain(&cache.remote_identities(&app.sync))
            {
                let id = view.add_peer(&summary.device, summary.device_id.as_deref());
                view.aliases.insert(peer_id(summary), id);
            }
            view.summaries = cache.snapshot(&app.sync);
        }
        view.add_wsl(app);
        view.hidden = app
            .hidden_devices
            .iter()
            .map(|d| view.resolve_canonical_id(d))
            .collect();
        // Keep disconnected/removed devices recoverable, even if no summary remains.
        for id in &view.hidden {
            if !view.choices.contains_key(id) && !view.aliases.values().any(|value| value == id) {
                view.choices.insert(id.clone(), id.clone());
            }
        }
        view
    }

    fn add_peer(&mut self, name: &str, device_id: Option<&str>) -> String {
        let name = name.trim();
        let alias = format!("peer:{name}");
        let id = device_id
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map_or_else(|| self.resolve_canonical_id(&alias), |v| format!("id:{v}"));
        self.aliases.insert(alias.clone(), id.clone());
        self.aliases.insert(format!("manifest:{name}"), id.clone());
        self.choices.insert(alias, name.to_owned());
        id
    }

    fn add_wsl(&mut self, app: &AppSettings) {
        let mut distros = BTreeMap::new();
        for device in self
            .recorded
            .iter()
            .chain(self.scopes.iter().map(|s| &s.id))
        {
            if let Some(key) = wsl_key(device) {
                let mut parts = device.split(':').skip(1);
                let distro = parts.next().unwrap_or_default();
                distros.insert(key.clone(), distro.to_owned());
                if let Some(install) = parts.next() {
                    let id = format!("id:{install}");
                    if self.aliases.values().any(|v| v == &id) {
                        self.aliases.insert(key, id);
                    }
                }
            }
        }
        for scope in &self.scopes {
            if let Some(peer) = &scope.covered_peer_id {
                self.aliases.insert(
                    format!("wsl:{}", scope.distro.to_ascii_lowercase()),
                    self.resolve_canonical_id(peer),
                );
            }
        }
        for distro in &app.wsl_distros {
            distros
                .entry(format!("wsl:{}", distro.to_ascii_lowercase()))
                .or_insert_with(|| distro.clone());
        }
        if app.include_wsl == Some(true) {
            for info in crate::extensions::cache::cached_wsl_distros() {
                let key = format!("wsl:{}", info.name.to_ascii_lowercase());
                if let Some(peer) = info.covered_by_peer {
                    let alias = self.resolve_canonical_id(&format!("peer:{peer}"));
                    self.aliases.entry(key.clone()).or_insert(alias);
                }
                distros.insert(key, info.name);
            }
        }
        let names: Vec<_> = distros.values().cloned().collect();
        for peer in &app.sync.session_peers {
            if let Some(distro) =
                crate::remote_node::detect_wsl_distro_for_peer(&peer.device, &peer.base_url, &names)
            {
                let id = self.resolve_canonical_id(&format!("peer:{}", peer.device));
                self.aliases
                    .entry(format!("wsl:{}", distro.to_ascii_lowercase()))
                    .or_insert(id);
            }
        }
        for (key, distro) in distros {
            if self.aliases.contains_key(&key) && app.skip_synced_distros {
                self.covered.insert(key.clone());
            }
            self.choices.insert(key, format!("WSL · {distro}"));
        }
    }

    pub fn resolve_canonical_id(&self, device: &str) -> String {
        let key = wsl_key(device).unwrap_or_else(|| device.to_owned());
        self.aliases.get(&key).cloned().unwrap_or(key)
    }

    pub fn is_peer_visible(&self, name: &str) -> bool {
        self.is_visible(&format!("peer:{name}"))
    }

    pub fn is_visible(&self, device: &str) -> bool {
        !self.hidden.contains(&self.resolve_canonical_id(device))
    }

    pub fn visible_summaries(&self) -> Arc<[Arc<Summary>]> {
        if self.hidden.is_empty() {
            return Arc::clone(&self.summaries);
        }
        self.summaries
            .iter()
            .filter(|s| self.is_peer_visible(&s.device))
            .cloned()
            .collect()
    }

    pub fn sql_visible(&self, id: &str) -> bool {
        self.is_visible(id) && !wsl_key(id).is_some_and(|key| self.covered.contains(&key))
    }

    pub fn visible_sql_devices(&self) -> Option<Vec<String>> {
        if self.covered.is_empty() && self.hidden.is_empty() {
            return None;
        }
        Some(
            std::iter::once("local".to_owned())
                .chain(
                    self.recorded
                        .iter()
                        .filter(|d| *d != "local" && self.sql_visible(d))
                        .cloned(),
                )
                .collect(),
        )
    }

    pub fn excluded_distros(&self) -> Vec<String> {
        self.choices
            .keys()
            .chain(&self.hidden)
            .filter(|key| !self.sql_visible(key))
            .filter_map(|key| key.strip_prefix("wsl:").map(str::to_owned))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    pub fn visibility_version(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.hidden.hash(&mut hasher);
        self.aliases.hash(&mut hasher);
        self.covered.hash(&mut hasher);
        hasher.finish()
    }

    pub fn matches(&self, device: &str, selection: Option<&str>) -> bool {
        let id = if device.is_empty() || device == "local" {
            "local".to_owned()
        } else if device.starts_with("wsl:")
            || device.starts_with("peer:")
            || device.starts_with("manifest:")
            || device.starts_with("id:")
        {
            self.resolve_canonical_id(device)
        } else {
            self.resolve_canonical_id(&format!("peer:{device}"))
        };
        !self.hidden.contains(&id)
            && selection.filter(|s| !s.trim().is_empty()).is_none_or(|s| {
                s.split(',')
                    .map(str::trim)
                    .any(|d| d == "all" || d == device || self.resolve_canonical_id(d) == id)
            })
    }

    pub fn other_devices(&self, app: &AppSettings) -> Vec<Value> {
        let mut seen: BTreeSet<_> = app
            .sync
            .session_peers
            .iter()
            .map(|p| self.resolve_canonical_id(&format!("peer:{}", p.device)))
            .collect();
        self.choices
            .iter()
            .filter(|(device, _)| seen.insert(self.resolve_canonical_id(device)))
            .map(|(device, label)| {
                json!({"device": device, "label": label, "visible": self.is_visible(device)})
            })
            .collect()
    }

    pub fn set_visible(&self, app: &mut AppSettings, device: &str, visible: bool) -> bool {
        if !self.choices.contains_key(device) {
            return false;
        }
        let id = self.resolve_canonical_id(device);
        app.hidden_devices
            .retain(|d| self.resolve_canonical_id(d) != id);
        if !visible {
            app.hidden_devices.push(id);
        }
        true
    }
}
