//! Local UI preferences (workspace aliases and hidden tools), persisted outside SQLite.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

const FILENAME: &str = "ui-settings.json";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UiSettings {
    pub hidden_tools: Vec<String>,
    pub workspace_aliases: BTreeMap<String, String>,
}

impl UiSettings {
    pub fn load_from_dir(data_dir: &Path) -> Result<Self> {
        let path = data_dir.join(FILENAME);
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .with_context(|| format!("invalid UI settings file {}", path.display())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error).with_context(|| format!("could not read {}", path.display())),
        }
    }

    pub fn save_to_dir(&self, data_dir: &Path) -> Result<PathBuf> {
        std::fs::create_dir_all(data_dir)?;
        let path = data_dir.join(FILENAME);
        let temp = data_dir.join("ui-settings.json.tmp");
        let sanitized = self.sanitized();
        let body = serde_json::to_string_pretty(&sanitized)?;
        std::fs::write(&temp, body)?;
        std::fs::rename(&temp, &path)?;
        Ok(path)
    }

    #[must_use]
    pub fn sanitized(&self) -> Self {
        let mut hidden_tools: Vec<String> = self
            .hidden_tools
            .iter()
            .map(|id| id.trim().to_owned())
            .filter(|id| !id.is_empty() && dm_core::Tool::from_id(id).is_some())
            .collect();
        hidden_tools.sort();
        hidden_tools.dedup();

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
