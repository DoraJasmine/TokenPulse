use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead};
use std::path::Path;
use std::sync::LazyLock;

use anyhow::Result;
use dm_core::{Record, RecordMetadata, Tokens, Tool, ToolEvent, Workspace, model_display};
use regex::Regex;
use serde_json::Value;

use super::{
    ParsedFile, SessionObservation, Signature, count, for_each_event, local_day, text, timestamp,
};

static SESSION_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^session_[0-9a-fA-F-]{8,}$").expect("session id pattern is valid")
});
static WORKSPACE_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:wd_[A-Za-z0-9._-]+|wm_[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$")
        .expect("workspace path pattern is valid")
});

#[derive(Clone, Default, PartialEq, Eq, serde::Serialize)]
struct Alias {
    model: Option<String>,
    display: Option<String>,
}

#[derive(Clone, Default, PartialEq, Eq, serde::Serialize)]
pub(super) struct Metadata {
    aliases: BTreeMap<String, Alias>,
    workspaces: BTreeMap<String, Workspace>,
}

impl Metadata {
    pub fn load(home: &Path) -> Result<Self> {
        let aliases = aliases(&read_optional(&home.join("config.toml"))?);
        let workspace_file = read_optional(&home.join("workspaces.json"))?;
        let workspace_data: Value = serde_json::from_str(&workspace_file).unwrap_or_default();
        let workspaces = workspace_data["workspaces"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, entry)| {
                (
                    id.clone(),
                    Workspace::from_path(text(entry, "root")).with_name(text(entry, "name")),
                )
            })
            .collect();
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

struct SessionPath<'a> {
    workspace: &'a str,
    id: &'a str,
    archived: bool,
    direct_file: bool,
}

fn path_parts<'a>(root: &Path, path: &'a Path) -> Option<SessionPath<'a>> {
    let mut parts = path.strip_prefix(root).ok()?.iter();
    let first = parts.next()?.to_str()?;
    let archived = first == ".kcd-archive";
    let workspace = if archived {
        parts.next()?.to_str()?
    } else {
        first
    };
    let id = parts.next()?.to_str()?;
    parts.next()?;
    let direct_file = parts.next().is_none();
    Some(SessionPath {
        workspace,
        id,
        archived,
        direct_file,
    })
}

impl SessionPath<'_> {
    fn recognized(&self) -> bool {
        WORKSPACE_PATH.is_match(self.workspace) && SESSION_PATH.is_match(self.id)
    }
}

pub(super) fn is_state_path(root: &Path, path: &Path) -> bool {
    path_parts(root, path).is_some_and(|parts| parts.direct_file && parts.recognized())
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StateMetadata {
    title: Option<String>,
    work_dir: Option<String>,
    cwd: Option<String>,
    created_at: Value,
    updated_at: Value,
}

impl StateMetadata {
    fn project(&self) -> Option<&str> {
        self.work_dir
            .as_deref()
            .into_iter()
            .chain(self.cwd.as_deref())
            .map(str::trim)
            .find(|path| !path.is_empty())
    }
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

pub(super) fn resume(
    reader: &mut dyn BufRead,
    root: &Path,
    path: &Path,
    metadata: &Metadata,
    parsed: &mut ParsedFile,
) -> Result<()> {
    let Some(parts) = path_parts(root, path) else {
        return Ok(());
    };
    let snapshot = path.file_name().is_some_and(|name| name == "state.json");
    let state = if snapshot {
        match serde_json::from_reader::<_, StateMetadata>(&mut *reader) {
            Ok(state) => state,
            Err(error) if error.is_io() => return Err(error.into()),
            Err(_) => StateMetadata::default(),
        }
    } else {
        StateMetadata::default()
    };
    let workspace = if let Some(project) = state.project() {
        let workspace = Workspace::from_path(Some(project));
        let label = metadata
            .workspaces
            .get(parts.workspace)
            .filter(|registered| registered.key == workspace.key)
            .map(|registered| registered.name.as_str());
        workspace.with_name(label)
    } else {
        metadata
            .workspaces
            .get(parts.workspace)
            .cloned()
            .unwrap_or_else(|| Workspace::from_path(None))
    };
    if parts.recognized() {
        parsed.session = Some(SessionObservation {
            id: parts.id.to_owned(),
            workspace_scope: Some(parts.workspace.to_owned()),
            workspace: workspace.clone(),
            title: super::metadata_title(state.title.as_deref()),
            created_at: Some(timestamp(&state.created_at)).filter(|time| *time > 0),
            updated_at: Some(timestamp(&state.updated_at)).filter(|time| *time > 0),
            archived: parts.archived,
            first_linkable: 0,
            from_state: snapshot,
        });
    }
    if snapshot {
        return Ok(());
    }
    for_each_event(reader, &["\"usage.record\"", "\"tool.call\""], |event| {
        if text(event, "type") == Some("usage.record") {
            if text(event, "usageScope").is_none_or(|scope| scope == "turn") {
                parsed
                    .records
                    .push(usage(event, Some(parts.id), &workspace, metadata));
            }
        } else if text(event, "type") == Some("context.append_loop_event") {
            let call = &event["event"];
            if let Some(name) =
                text(call, "name").filter(|_| text(call, "type") == Some("tool.call"))
            {
                let time = count(event, "time");
                let time = if time == 0 { count(call, "time") } else { time };
                parsed.events.push(ToolEvent {
                    day: local_day(time),
                    name: name.to_owned(),
                });
            }
        }
    })
}

fn usage(
    event: &Value,
    session: Option<&str>,
    workspace: &Workspace,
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
            workspace_key: workspace.key.clone(),
            workspace_name: workspace.name.clone(),
            session: session.map(str::to_owned),
            native_id: None,
            tokens,
            cache_creation_short: usage.get("inputCacheCreationShort").map(super::integer),
            cache_creation_long: usage.get("inputCacheCreationLong").map(super::integer),
            requests: 1,
            metadata: RecordMetadata {
                reasoning_effort: text(event, "thinkingEffort")
                    .or_else(|| text(event, "reasoningEffort"))
                    .or_else(|| text(event, "effort"))
                    .and_then(dm_core::normalize_reasoning_effort)
                    .or_else(|| {
                        event
                            .get("thinking")
                            .and_then(Value::as_bool)
                            .filter(|&enabled| enabled)
                            .map(|_| "thinking".to_owned())
                    }),
                ..RecordMetadata::default()
            },
            rate_key: None,
        },
    )
}
