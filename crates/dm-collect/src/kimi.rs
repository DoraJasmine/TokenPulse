use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, BufRead};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::Result;
use dm_core::{Record, RecordMetadata, Tokens, Tool, ToolEvent, model_display};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::Value;

use super::{ParsedFile, Signature, basename, count, for_each_event, local_day, text, workspace};

static WORKSPACE_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:wd_([\w.-]+)_[0-9a-f]+|wm_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$")
        .expect("workspace id pattern is valid")
});

#[derive(Default, PartialEq, Eq, serde::Serialize)]
struct Alias {
    model: Option<String>,
    display: Option<String>,
}

#[derive(Default, PartialEq, Eq, serde::Serialize)]
pub(super) struct Metadata {
    aliases: BTreeMap<String, Alias>,
    workspaces: BTreeMap<String, (String, String)>,
}

impl Metadata {
    pub fn load<'a>(home: &Path, files: impl Iterator<Item = &'a PathBuf>) -> Result<Self> {
        let aliases = aliases(&read_optional(&home.join("config.toml"))?);
        let workspace_file = read_optional(&home.join("workspaces.json"))?;
        let workspace_data: Value = serde_json::from_str(&workspace_file).unwrap_or_default();
        let sessions = home.join("sessions");
        let projects: BTreeSet<_> = files
            .filter_map(|path| path.strip_prefix(&sessions).ok()?.iter().next()?.to_str())
            .collect();
        let mut workspaces = BTreeMap::new();
        for project in projects {
            let Some(captures) = WORKSPACE_ID.captures(project) else {
                continue;
            };
            let local = &workspace_data["workspaces"][project];
            let fallback = captures.get(1).map_or_else(
                || project.to_owned(),
                |name| {
                    percent_decode_str(name.as_str())
                        .decode_utf8_lossy()
                        .replace('_', " ")
                },
            );
            let (key, name) = if let Some(root) = text(local, "root")
                .map(str::trim)
                .filter(|name| !name.is_empty())
            {
                let name = text(local, "name")
                    .map(str::trim)
                    .filter(|name| !name.is_empty());
                (
                    root.to_owned(),
                    name.unwrap_or_else(|| basename(root)).to_owned(),
                )
            } else if let Some(cwd) = state_dir(&sessions.join(project))? {
                (cwd.clone(), basename(&cwd).to_owned())
            } else {
                (project.to_owned(), fallback)
            };
            workspaces.insert(project.to_owned(), (key, name));
        }
        Ok(Self {
            aliases,
            workspaces,
        })
    }

    fn model(&self, raw: &str) -> (String, String) {
        if let Some(alias) = self.aliases.get(raw) {
            let model = alias.model.as_deref().unwrap_or(raw);
            return (
                model.to_owned(),
                alias.display.as_deref().unwrap_or(model).to_owned(),
            );
        }
        if raw == "__kimi_env_model__" {
            return (raw.into(), "Env model".into());
        }
        let bare = raw.rsplit('/').next().unwrap_or(raw);
        (bare.to_owned(), model_display(bare))
    }
}

fn read_optional(path: &Path) -> io::Result<String> {
    match fs::read_to_string(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        result => result,
    }
}

fn state_dir(path: &Path) -> io::Result<Option<String>> {
    let mut newest = None;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let file = entry.path().join("state.json");
        if let Ok(modified) = file.metadata().and_then(|metadata| metadata.modified()) {
            if newest.as_ref().is_none_or(|(time, _)| modified > *time) {
                newest = Some((modified, file));
            }
        }
    }
    let Some((_, file)) = newest else {
        return Ok(None);
    };
    let data: Value = serde_json::from_str(&read_optional(&file)?).unwrap_or_default();
    Ok(text(&data, "cwd")
        .map(str::trim)
        .filter(|cwd| !cwd.is_empty())
        .map(str::to_owned))
}

fn aliases(config: &str) -> BTreeMap<String, Alias> {
    let mut aliases = BTreeMap::<String, Alias>::new();
    let mut name = None;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            name = line
                .strip_prefix("[models.\"")
                .and_then(|line| line.strip_suffix("\"]"));
        } else if let Some((name, (key, value))) = name.zip(line.split_once('=')) {
            let key = key.trim();
            if matches!(key, "model" | "display_name") {
                if let Some(value) = value
                    .trim()
                    .strip_prefix('"')
                    .and_then(|value| value.split_once('"'))
                {
                    let alias = aliases.entry(name.to_owned()).or_default();
                    let field = if key == "model" {
                        &mut alias.model
                    } else {
                        &mut alias.display
                    };
                    *field = Some(value.0.to_owned());
                }
            }
        }
    }

    if let Ok(name) = std::env::var("KIMI_MODEL_NAME") {
        let name = name.trim();
        if !name.is_empty() {
            let model = std::env::var("KIMI_MODEL_ID")
                .ok()
                .filter(|value| !value.trim().is_empty());
            aliases.insert(
                "__kimi_env_model__".into(),
                Alias {
                    model: Some(model.unwrap_or_else(|| name.to_owned())),
                    display: Some(name.to_owned()),
                },
            );
        }
    }
    aliases
}

pub(super) fn parse(
    reader: impl BufRead,
    root: &Path,
    path: &Path,
    metadata: &Metadata,
) -> Result<ParsedFile> {
    let mut output = ParsedFile::default();
    let mut relative = path
        .strip_prefix(root)?
        .iter()
        .filter_map(|part| part.to_str());
    let project = relative.next();
    let session = relative.next();
    let workspace = project
        .and_then(|key| metadata.workspaces.get(key))
        .cloned()
        .unwrap_or_else(|| workspace(project));
    for_each_event(reader, &["\"usage.record\"", "\"tool.call\""], |event| {
        if text(event, "type") == Some("usage.record") {
            if text(event, "usageScope").is_none_or(|scope| scope == "turn") {
                output
                    .records
                    .push(usage(event, session, &workspace, metadata));
            }
        } else if text(event, "type") == Some("context.append_loop_event") {
            let call = &event["event"];
            if let Some(name) =
                text(call, "name").filter(|_| text(call, "type") == Some("tool.call"))
            {
                let time = count(event, "time");
                let time = if time == 0 { count(call, "time") } else { time };
                output.events.push(ToolEvent {
                    day: local_day(time),
                    name: name.to_owned(),
                });
            }
        }
    })?;
    Ok(output)
}

fn usage(
    event: &Value,
    session: Option<&str>,
    workspace: &(String, String),
    metadata: &Metadata,
) -> (Option<Signature>, Record) {
    let usage = &event["usage"];
    let tokens = Tokens {
        input_other: count(usage, "inputOther"),
        output: count(usage, "output"),
        input_cache_read: count(usage, "inputCacheRead"),
        input_cache_creation: count(usage, "inputCacheCreation"),
    };
    let model = text(event, "model").unwrap_or("unknown");
    let time = count(event, "time");
    let signature = (time != 0).then(|| Signature::Kimi(model.into(), time, tokens));
    let (model_resolved, model_display) = metadata.model(model);
    (
        signature,
        Record {
            tool: Tool::KimiCode,
            time,
            day: local_day(time),
            model: model.into(),
            model_resolved,
            model_display,
            workspace_key: workspace.0.clone(),
            workspace_name: workspace.1.clone(),
            session: session.map(str::to_owned),
            native_id: None,
            tokens,
            cache_creation_short: usage.get("inputCacheCreationShort").map(super::integer),
            cache_creation_long: usage.get("inputCacheCreationLong").map(super::integer),
            requests: 1,
            metadata: RecordMetadata::default(),
            rate_key: None,
        },
    )
}
