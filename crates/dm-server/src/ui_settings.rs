//! Local UI preferences (workspace aliases and hidden tools), backed by `AppSettings`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::{Deserialize, Serialize};

use super::app_settings::{AppSettings, sanitize_hidden_tools};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UiSettings {
    pub hidden_tools: Vec<String>,
    pub workspace_aliases: BTreeMap<String, String>,
}

impl UiSettings {
    pub fn load_from_dir(data_dir: &Path) -> Result<Self> {
        let app = AppSettings::load_from_dir(data_dir)?;
        Ok(Self {
            hidden_tools: app.hidden_tools,
            workspace_aliases: app.workspace_aliases,
        })
    }

    pub fn save_to_dir(&self, data_dir: &Path) -> Result<PathBuf> {
        let mut app = AppSettings::load_from_dir(data_dir).unwrap_or_default();
        let sanitized = self.sanitized();
        app.hidden_tools = sanitized.hidden_tools;
        app.workspace_aliases = sanitized.workspace_aliases;
        app.save_to_dir(data_dir)
    }

    #[must_use]
    pub fn sanitized(&self) -> Self {
        let hidden_tools = sanitize_hidden_tools(&self.hidden_tools);

        let workspace_aliases = self
            .workspace_aliases
            .iter()
            .filter_map(|(key, alias)| {
                let k = key.trim();
                let v = alias.trim();
                (!k.is_empty() && !v.is_empty()).then(|| (k.to_owned(), v.to_owned()))
            })
            .collect();

        Self {
            hidden_tools,
            workspace_aliases,
        }
    }

    #[must_use]
    pub fn display_workspace<'a>(&'a self, key: &str, fallback: &'a str) -> &'a str {
        self.workspace_aliases
            .get(key)
            .map(String::as_str)
            .filter(|alias| !alias.is_empty())
            .unwrap_or(fallback)
    }
}
