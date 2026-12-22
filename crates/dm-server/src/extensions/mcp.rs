//! Source-verified 9-tool MCP adapters (JSON + `toml_edit` format-preserving) with
//! global + authorized-project scopes, secret-value preservation, backup & atomic verification.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{
    ExtError, ExtensionRoots, McpServerEntry, ToolExtensionCapabilities, atomic_write_verified,
    backup_file, ensure_not_symlink, skills,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConfigFormat {
    JsonMcpServers,
    JsonZcodeNested,
    TomlCodex,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ToolAdapterSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub format: ConfigFormat,
    pub allow_sse: bool,
}

pub(crate) const TOOL_SPECS: [ToolAdapterSpec; 9] = [
    ToolAdapterSpec {
        id: "claude-code",
        label: "Claude Code",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "codex",
        label: "Codex",
        format: ConfigFormat::TomlCodex,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "gemini",
        label: "Gemini CLI",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "kimi-code",
        label: "Kimi Code",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "dsh",
        label: "dsh",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "omp",
        label: "Oh My Pi",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "zcode",
        label: "ZCode",
        format: ConfigFormat::JsonZcodeNested,
        allow_sse: true,
    },
    ToolAdapterSpec {
        id: "antigravity",
        label: "Antigravity",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: false,
    },
    ToolAdapterSpec {
        id: "cursor",
        label: "Cursor",
        format: ConfigFormat::JsonMcpServers,
        allow_sse: true,
    },
];

pub(crate) fn find_tool(id: &str) -> Option<ToolAdapterSpec> {
    TOOL_SPECS.iter().copied().find(|t| t.id == id)
}

pub(crate) fn global_config_path(home: &Path, tool: &str) -> Option<PathBuf> {
    match tool {
        "claude-code" => Some(home.join(".claude.json")),
        "codex" => Some(home.join(".codex").join("config.toml")),
        "gemini" => Some(home.join(".gemini").join("settings.json")),
        "kimi-code" => Some(home.join(".kimi-code").join("mcp.json")),
        "dsh" => Some(home.join(".dsh").join("mcp.json")),
        "omp" => {
            let primary = home.join(".omp").join("agent").join("mcp.json");
            let legacy = home.join(".pi").join("agent").join("mcp.json");
            if !primary.exists() && legacy.exists() {
                Some(legacy)
            } else {
                Some(primary)
            }
        }
        "zcode" => Some(home.join(".zcode").join("cli").join("config.json")),
        "antigravity" => Some(
            home.join(".gemini")
                .join("antigravity")
                .join("mcp_config.json"),
        ),
        "cursor" => Some(home.join(".cursor").join("mcp.json")),
        _ => None,
    }
}

pub(crate) fn project_config_path(project: &Path, tool: &str) -> Option<(PathBuf, ConfigFormat)> {
    match tool {
        "claude-code" => Some((project.join(".mcp.json"), ConfigFormat::JsonMcpServers)),
        "cursor" => Some((
            project.join(".cursor").join("mcp.json"),
            ConfigFormat::JsonMcpServers,
        )),
        "codex" => Some((
            project.join(".codex").join("config.toml"),
            ConfigFormat::TomlCodex,
        )),
        _ => None,
    }
}

#[derive(Clone)]
pub(crate) struct ResolvedLocalSpec {
    pub transport: String,
    pub target: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
    pub cwd: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpUpsertPayload {
    pub tool: String,
    pub name: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
    pub transport: String,
    pub target: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// New or updated env key/value pairs; empty value for an existing key preserves old secret.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Existing env keys to keep untouched without re-submitting secrets.
    #[serde(default)]
    pub preserve_env_keys: Vec<String>,
    /// New or updated HTTP header key/value pairs.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// Existing header keys to keep untouched without re-submitting secrets.
    #[serde(default)]
    pub preserve_header_keys: Vec<String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTogglePayload {
    pub tool: String,
    pub name: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
    pub disabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDeletePayload {
    pub tool: String,
    pub name: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub confirm: bool,
}

pub(crate) fn valid_server_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-:@".contains(&b))
}

pub(crate) fn tool_capabilities(roots: &ExtensionRoots) -> Vec<ToolExtensionCapabilities> {
    TOOL_SPECS
        .iter()
        .map(|spec| {
            let mcp_path = global_config_path(&roots.home, spec.id).unwrap_or_default();
            let skill_dir = skills::tool_skills_dir(&roots.home, spec.id).unwrap_or_default();
            let installed = mcp_path.exists()
                || mcp_path.parent().is_some_and(Path::exists)
                || skill_dir.exists()
                || skill_dir.parent().is_some_and(Path::exists);
            ToolExtensionCapabilities {
                id: spec.id,
                label: spec.label,
                mcp_writable: true,
                mcp_format: match spec.format {
                    ConfigFormat::TomlCodex => "toml",
                    ConfigFormat::JsonMcpServers | ConfigFormat::JsonZcodeNested => "json",
                },
                mcp_transports: if spec.allow_sse {
                    vec!["stdio", "http", "sse"]
                } else {
                    vec!["stdio", "http"]
                },
                mcp_config_path: mcp_path.display().to_string(),
                skills_writable: true,
                skills_dir: skill_dir.display().to_string(),
                installed,
            }
        })
        .collect()
}

pub(crate) fn scan_all(roots: &ExtensionRoots) -> Vec<McpServerEntry> {
    let mut out = Vec::new();
    for spec in TOOL_SPECS {
        if let Some(path) = global_config_path(&roots.home, spec.id) {
            collect_from_file(spec, spec.format, &path, "global", None, true, &mut out);
        }
    }
    // Secondary / fallback global MCP config paths (CC Switch & ecosystem conventions)
    let secondary_files: [(&str, ConfigFormat, PathBuf); 6] = [
        (
            "claude-code",
            ConfigFormat::JsonMcpServers,
            roots.home.join(".claude").join("settings.json"),
        ),
        (
            "claude-code",
            ConfigFormat::JsonMcpServers,
            roots.home.join(".claude").join("mcp.json"),
        ),
        (
            "kimi-code",
            ConfigFormat::JsonMcpServers,
            roots.home.join(".kimi").join("mcp.json"),
        ),
        (
            "omp",
            ConfigFormat::JsonMcpServers,
            roots.home.join(".pi").join("agent").join("mcp.json"),
        ),
        (
            "zcode",
            ConfigFormat::JsonZcodeNested,
            roots.home.join(".zcode").join("mcp.json"),
        ),
        (
            "cursor",
            ConfigFormat::TomlCodex,
            roots.home.join(".grok").join("config.toml"),
        ),
    ];
    for (tool_id, fmt, path) in secondary_files {
        if let Some(spec) = find_tool(tool_id) {
            if path.is_file() {
                let before = out.len();
                collect_from_file(spec, fmt, &path, "global", None, false, &mut out);
                // Deduplicate secondary entries already present from primary config for same tool
                if out.len() > before {
                    let mut existing: std::collections::BTreeSet<(String, String)> = out[..before]
                        .iter()
                        .filter(|e| e.scope == "global")
                        .map(|e| (e.tool.to_owned(), e.name.clone()))
                        .collect();
                    let tail = out.split_off(before);
                    for entry in tail {
                        if existing.insert((entry.tool.to_owned(), entry.name.clone())) {
                            out.push(entry);
                        }
                    }
                }
            }
        }
    }
    // Authorized local project MCP configs (never treat user home or filesystem root as a project)
    let home_canon = roots.home.canonicalize().ok();
    for proj in &roots.authorized_projects {
        if proj.parent().is_none() || home_canon.as_deref() == Some(proj.as_path()) {
            continue;
        }
        let proj_str = super::clean_display_path(proj);
        for tool_id in ["claude-code", "cursor", "codex"] {
            if let (Some(spec), Some((path, fmt))) =
                (find_tool(tool_id), project_config_path(proj, tool_id))
            {
                if path.is_file() {
                    collect_from_file(spec, fmt, &path, "project", Some(&proj_str), true, &mut out);
                }
            }
        }
    }
    out
}

fn collect_from_file(
    spec: ToolAdapterSpec,
    format: ConfigFormat,
    path: &Path,
    scope: &'static str,
    project_path: Option<&str>,
    writable: bool,
    out: &mut Vec<McpServerEntry>,
) {
    match format {
        ConfigFormat::JsonMcpServers => {
            collect_json(spec, path, false, scope, project_path, writable, out);
        }
        ConfigFormat::JsonZcodeNested => {
            collect_json(spec, path, true, scope, project_path, writable, out);
        }
        ConfigFormat::TomlCodex => {
            collect_codex_toml(spec, path, scope, project_path, writable, out);
        }
    }
}

fn collect_json(
    spec: ToolAdapterSpec,
    path: &Path,
    zcode_nested: bool,
    scope: &'static str,
    project_path: Option<&str>,
    writable: bool,
    out: &mut Vec<McpServerEntry>,
) {
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    let Ok(root) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        return;
    };
    let servers = if zcode_nested {
        root.get("mcp")
            .and_then(|m| m.get("servers"))
            .and_then(Value::as_object)
            .or_else(|| root.get("mcpServers").and_then(Value::as_object))
    } else {
        root.get("mcpServers").and_then(Value::as_object)
    };
    let Some(servers) = servers else {
        return;
    };
    let source_file = super::clean_display_path(path);
    for (name, cfg) in servers {
        let Some(obj) = cfg.as_object() else {
            continue;
        };
        let url = obj
            .get("url")
            .or_else(|| obj.get("serverUrl"))
            .and_then(Value::as_str);
        let command = obj.get("command").and_then(Value::as_str);
        let (transport, target) = if let Some(url) = url {
            let kind = match obj.get("type").and_then(Value::as_str) {
                Some("sse") => "sse",
                _ => "http",
            };
            (kind, url.to_owned())
        } else if let Some(cmd) = command {
            ("stdio", cmd.to_owned())
        } else {
            ("unknown", String::new())
        };
        let args = obj
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let mut env_keys: Vec<String> = obj
            .get("env")
            .and_then(Value::as_object)
            .map(|env| env.keys().cloned().collect())
            .unwrap_or_default();
        env_keys.sort();
        let mut header_keys: Vec<String> = obj
            .get("headers")
            .and_then(Value::as_object)
            .map(|hdr| hdr.keys().cloned().collect())
            .unwrap_or_default();
        header_keys.sort();
        let disabled = obj
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || obj.get("enabled").and_then(Value::as_bool) == Some(false);
        out.push(McpServerEntry {
            tool: spec.id,
            tool_label: spec.label,
            name: name.clone(),
            scope,
            project_path: project_path.map(ToOwned::to_owned),
            transport,
            target,
            args,
            env_keys,
            header_keys,
            disabled,
            writable,
            source_file: source_file.clone(),
        });
    }
}

fn collect_codex_toml(
    spec: ToolAdapterSpec,
    path: &Path,
    scope: &'static str,
    project_path: Option<&str>,
    writable: bool,
    out: &mut Vec<McpServerEntry>,
) {
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    let Ok(root) = toml::from_str::<toml::Value>(&text) else {
        return;
    };
    let Some(servers) = root
        .get("mcp_servers")
        .and_then(toml::Value::as_table)
        .or_else(|| {
            root.get("mcp")
                .and_then(|m| m.get("servers"))
                .and_then(toml::Value::as_table)
        })
    else {
        return;
    };
    let source_file = super::clean_display_path(path);
    for (name, cfg) in servers {
        let Some(table) = cfg.as_table() else {
            continue;
        };
        let (transport, target) = if let Some(url) = table.get("url").and_then(toml::Value::as_str)
        {
            let kind = match table.get("type").and_then(toml::Value::as_str) {
                Some("sse") => "sse",
                _ => "http",
            };
            (kind, url.to_owned())
        } else if let Some(cmd) = table.get("command").and_then(toml::Value::as_str) {
            ("stdio", cmd.to_owned())
        } else {
            ("unknown", String::new())
        };
        let args = table
            .get("args")
            .and_then(toml::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(toml::Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let mut env_keys: Vec<String> = table
            .get("env")
            .and_then(toml::Value::as_table)
            .map(|env| env.keys().cloned().collect())
            .unwrap_or_default();
        env_keys.sort();
        let mut header_keys: Vec<String> = table
            .get("http_headers")
            .or_else(|| table.get("headers"))
            .and_then(toml::Value::as_table)
            .map(|hdr| hdr.keys().cloned().collect())
            .unwrap_or_default();
        header_keys.sort();
        let disabled = table.get("enabled").and_then(toml::Value::as_bool) == Some(false);
        out.push(McpServerEntry {
            tool: spec.id,
            tool_label: spec.label,
            name: name.clone(),
            scope,
            project_path: project_path.map(ToOwned::to_owned),
            transport,
            target,
            args,
            env_keys,
            header_keys,
            disabled,
            writable,
            source_file: source_file.clone(),
        });
    }
}

fn resolve_target_file(
    roots: &ExtensionRoots,
    tool: &str,
    scope: Option<&str>,
    project_path: Option<&str>,
) -> Result<(ToolAdapterSpec, PathBuf, ConfigFormat), ExtError> {
    let spec = find_tool(tool).ok_or(ExtError::UnsupportedTool)?;
    if scope == Some("project") || project_path.is_some_and(|s| !s.trim().is_empty()) {
        let proj = roots.authorize_project(project_path.unwrap_or_default())?;
        let (path, fmt) = project_config_path(&proj, spec.id).ok_or(ExtError::UnsupportedTool)?;
        ensure_not_symlink(&path)?;
        super::ensure_within_root(&proj, &path)?;
        Ok((spec, path, fmt))
    } else {
        let path = global_config_path(&roots.home, spec.id).ok_or(ExtError::UnsupportedTool)?;
        ensure_not_symlink(&path)?;
        Ok((spec, path, spec.format))
    }
}

fn merge_secrets(
    existing: &BTreeMap<String, String>,
    submitted: &BTreeMap<String, String>,
    preserve_keys: &[String],
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for key in preserve_keys {
        if let Some(old) = existing.get(key) {
            out.insert(key.clone(), old.clone());
        }
    }
    for (k, v) in submitted {
        let k_trim = k.trim();
        if k_trim.is_empty() {
            continue;
        }
        if v.is_empty() {
            if let Some(old) = existing.get(k_trim) {
                out.insert(k_trim.to_owned(), old.clone());
            }
        } else {
            out.insert(k_trim.to_owned(), v.clone());
        }
    }
    out
}

pub(crate) fn upsert_server(
    roots: &ExtensionRoots,
    payload: &McpUpsertPayload,
) -> Result<Value, ExtError> {
    let name = payload.name.trim();
    if !valid_server_name(name) {
        return Err(ExtError::InvalidName);
    }
    let (spec, path, format) = resolve_target_file(
        roots,
        &payload.tool,
        payload.scope.as_deref(),
        payload.project_path.as_deref(),
    )?;
    let transport = payload.transport.trim().to_ascii_lowercase();
    if !matches!(transport.as_str(), "stdio" | "http" | "sse") {
        return Err(ExtError::UnsupportedTransport);
    }
    if transport == "sse" && !spec.allow_sse {
        return Err(ExtError::UnsupportedTransport);
    }
    let target = payload.target.trim();
    if target.is_empty() {
        return Err(ExtError::InvalidSpec);
    }
    if matches!(transport.as_str(), "http" | "sse")
        && !(target.starts_with("http://") || target.starts_with("https://"))
    {
        return Err(ExtError::InvalidSpec);
    }

    let existing_spec = load_resolved_spec(
        roots,
        &payload.tool,
        name,
        payload.scope.as_deref(),
        payload.project_path.as_deref(),
    )
    .ok();
    let empty_map = BTreeMap::new();
    let merged_env = merge_secrets(
        existing_spec.as_ref().map_or(&empty_map, |s| &s.env),
        &payload.env,
        &payload.preserve_env_keys,
    );
    let merged_headers = merge_secrets(
        existing_spec.as_ref().map_or(&empty_map, |s| &s.headers),
        &payload.headers,
        &payload.preserve_header_keys,
    );

    let backup = backup_file(&roots.data_dir, spec.id, &path)?;
    match format {
        ConfigFormat::JsonMcpServers => write_json_upsert(
            &path,
            false,
            name,
            &transport,
            target,
            &payload.args,
            &merged_env,
            &merged_headers,
            payload.disabled,
            backup.as_deref(),
        )?,
        ConfigFormat::JsonZcodeNested => write_json_upsert(
            &path,
            true,
            name,
            &transport,
            target,
            &payload.args,
            &merged_env,
            &merged_headers,
            payload.disabled,
            backup.as_deref(),
        )?,
        ConfigFormat::TomlCodex => write_toml_upsert(
            &path,
            name,
            &transport,
            target,
            &payload.args,
            &merged_env,
            &merged_headers,
            payload.disabled,
            backup.as_deref(),
        )?,
    }
    Ok(json!({
        "ok": true,
        "tool": spec.id,
        "name": name,
        "envKeys": merged_env.keys().collect::<Vec<_>>(),
        "headerKeys": merged_headers.keys().collect::<Vec<_>>(),
        "backup": backup.map(|p| p.display().to_string()),
    }))
}

#[allow(clippy::too_many_arguments)]
fn write_json_upsert(
    path: &Path,
    zcode_nested: bool,
    name: &str,
    transport: &str,
    target: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    headers: &BTreeMap<String, String>,
    disabled: bool,
    backup: Option<&Path>,
) -> Result<(), ExtError> {
    let mut root: Value = if path.exists() {
        let text = fs::read_to_string(path).map_err(|_| ExtError::IoFailed)?;
        if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|_| ExtError::ParseFailed)?
        }
    } else {
        json!({})
    };
    let root_obj = root.as_object_mut().ok_or(ExtError::ParseFailed)?;
    let map = if zcode_nested {
        let mcp_val = root_obj.entry("mcp").or_insert_with(|| json!({}));
        let mcp_obj = mcp_val.as_object_mut().ok_or(ExtError::ParseFailed)?;
        let srv_val = mcp_obj.entry("servers").or_insert_with(|| json!({}));
        srv_val.as_object_mut().ok_or(ExtError::ParseFailed)?
    } else {
        let srv_val = root_obj.entry("mcpServers").or_insert_with(|| json!({}));
        srv_val.as_object_mut().ok_or(ExtError::ParseFailed)?
    };

    let mut entry = map
        .get(name)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for k in [
        "command",
        "args",
        "env",
        "url",
        "serverUrl",
        "headers",
        "type",
        "disabled",
        "enabled",
    ] {
        entry.remove(k);
    }
    if transport == "stdio" {
        entry.insert("command".into(), Value::String(target.to_owned()));
        if !args.is_empty() {
            entry.insert(
                "args".into(),
                Value::Array(args.iter().map(|a| Value::String(a.clone())).collect()),
            );
        }
        if !env.is_empty() {
            let mut env_obj = Map::new();
            for (k, v) in env {
                env_obj.insert(k.clone(), Value::String(v.clone()));
            }
            entry.insert("env".into(), Value::Object(env_obj));
        }
    } else {
        entry.insert("type".into(), Value::String(transport.to_owned()));
        entry.insert("url".into(), Value::String(target.to_owned()));
        if !headers.is_empty() {
            let mut hdr_obj = Map::new();
            for (k, v) in headers {
                hdr_obj.insert(k.clone(), Value::String(v.clone()));
            }
            entry.insert("headers".into(), Value::Object(hdr_obj));
        }
    }
    if disabled {
        entry.insert("disabled".into(), Value::Bool(true));
    }
    map.insert(name.to_owned(), Value::Object(entry));

    let serialized = serde_json::to_string_pretty(&root).map_err(|_| ExtError::IoFailed)?;
    atomic_write_verified(path, &format!("{serialized}\n"), backup, |text| {
        serde_json::from_str::<Value>(text).is_ok()
    })
}

#[allow(clippy::too_many_arguments)]
fn write_toml_upsert(
    path: &Path,
    name: &str,
    transport: &str,
    target: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    headers: &BTreeMap<String, String>,
    disabled: bool,
    backup: Option<&Path>,
) -> Result<(), ExtError> {
    let existing = if path.exists() {
        fs::read_to_string(path).map_err(|_| ExtError::IoFailed)?
    } else {
        String::new()
    };
    let mut doc = existing
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ExtError::ParseFailed)?;
    if !doc.contains_key("mcp_servers") {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        doc["mcp_servers"] = toml_edit::Item::Table(t);
    }
    let servers = doc["mcp_servers"]
        .as_table_mut()
        .ok_or(ExtError::ParseFailed)?;
    let mut table = toml_edit::Table::new();
    if transport == "stdio" {
        table["command"] = toml_edit::value(target);
        if !args.is_empty() {
            let mut arr = toml_edit::Array::new();
            for a in args {
                arr.push(a.as_str());
            }
            table["args"] = toml_edit::Item::Value(toml_edit::Value::Array(arr));
        }
        if !env.is_empty() {
            let mut inline = toml_edit::InlineTable::new();
            for (k, v) in env {
                inline.insert(k, v.as_str().into());
            }
            table["env"] = toml_edit::Item::Value(toml_edit::Value::InlineTable(inline));
        }
    } else {
        if transport == "sse" {
            table["type"] = toml_edit::value("sse");
        }
        table["url"] = toml_edit::value(target);
        if !headers.is_empty() {
            let mut inline = toml_edit::InlineTable::new();
            for (k, v) in headers {
                inline.insert(k, v.as_str().into());
            }
            table["http_headers"] = toml_edit::Item::Value(toml_edit::Value::InlineTable(inline));
        }
    }
    if disabled {
        table["enabled"] = toml_edit::value(false);
    }
    servers[name] = toml_edit::Item::Table(table);

    let out = doc.to_string();
    atomic_write_verified(path, &out, backup, |text| {
        text.parse::<toml_edit::DocumentMut>().is_ok()
    })
}

pub(crate) fn toggle_server(
    roots: &ExtensionRoots,
    payload: &McpTogglePayload,
) -> Result<Value, ExtError> {
    let name = payload.name.trim();
    if !valid_server_name(name) {
        return Err(ExtError::InvalidName);
    }
    let (spec, path, format) = resolve_target_file(
        roots,
        &payload.tool,
        payload.scope.as_deref(),
        payload.project_path.as_deref(),
    )?;
    if !path.exists() {
        return Err(ExtError::NotFound);
    }
    let backup = backup_file(&roots.data_dir, spec.id, &path)?;
    match format {
        ConfigFormat::JsonMcpServers | ConfigFormat::JsonZcodeNested => {
            let text = fs::read_to_string(&path).map_err(|_| ExtError::IoFailed)?;
            let mut root: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|_| ExtError::ParseFailed)?;
            let entry = if format == ConfigFormat::JsonZcodeNested {
                root.get_mut("mcp")
                    .and_then(|m| m.get_mut("servers"))
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.get_mut(name))
            } else {
                root.get_mut("mcpServers")
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.get_mut(name))
            }
            .and_then(Value::as_object_mut)
            .ok_or(ExtError::NotFound)?;
            if payload.disabled {
                entry.insert("disabled".into(), Value::Bool(true));
                entry.remove("enabled");
            } else {
                entry.remove("disabled");
                entry.remove("enabled");
            }
            let serialized = serde_json::to_string_pretty(&root).map_err(|_| ExtError::IoFailed)?;
            atomic_write_verified(&path, &format!("{serialized}\n"), backup.as_deref(), |t| {
                serde_json::from_str::<Value>(t).is_ok()
            })?;
        }
        ConfigFormat::TomlCodex => {
            let text = fs::read_to_string(&path).map_err(|_| ExtError::IoFailed)?;
            let mut doc = text
                .parse::<toml_edit::DocumentMut>()
                .map_err(|_| ExtError::ParseFailed)?;
            let entry = doc
                .get_mut("mcp_servers")
                .and_then(toml_edit::Item::as_table_mut)
                .and_then(|t| t.get_mut(name))
                .and_then(toml_edit::Item::as_table_mut)
                .ok_or(ExtError::NotFound)?;
            if payload.disabled {
                entry["enabled"] = toml_edit::value(false);
            } else {
                entry.remove("enabled");
            }
            atomic_write_verified(&path, &doc.to_string(), backup.as_deref(), |t| {
                t.parse::<toml_edit::DocumentMut>().is_ok()
            })?;
        }
    }
    Ok(json!({
        "ok": true,
        "tool": spec.id,
        "name": name,
        "disabled": payload.disabled,
    }))
}

pub(crate) fn delete_server(
    roots: &ExtensionRoots,
    payload: &McpDeletePayload,
) -> Result<Value, ExtError> {
    let name = payload.name.trim();
    if !valid_server_name(name) {
        return Err(ExtError::InvalidName);
    }
    let (spec, path, format) = resolve_target_file(
        roots,
        &payload.tool,
        payload.scope.as_deref(),
        payload.project_path.as_deref(),
    )?;
    if !path.exists() {
        return Err(ExtError::NotFound);
    }
    let backup = backup_file(&roots.data_dir, spec.id, &path)?;
    match format {
        ConfigFormat::JsonMcpServers | ConfigFormat::JsonZcodeNested => {
            let text = fs::read_to_string(&path).map_err(|_| ExtError::IoFailed)?;
            let mut root: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|_| ExtError::ParseFailed)?;
            let removed = if format == ConfigFormat::JsonZcodeNested {
                root.get_mut("mcp")
                    .and_then(|m| m.get_mut("servers"))
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.remove(name))
            } else {
                root.get_mut("mcpServers")
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.remove(name))
            };
            if removed.is_none() {
                return Err(ExtError::NotFound);
            }
            let serialized = serde_json::to_string_pretty(&root).map_err(|_| ExtError::IoFailed)?;
            atomic_write_verified(&path, &format!("{serialized}\n"), backup.as_deref(), |t| {
                serde_json::from_str::<Value>(t).is_ok()
            })?;
        }
        ConfigFormat::TomlCodex => {
            let text = fs::read_to_string(&path).map_err(|_| ExtError::IoFailed)?;
            let mut doc = text
                .parse::<toml_edit::DocumentMut>()
                .map_err(|_| ExtError::ParseFailed)?;
            let removed = doc
                .get_mut("mcp_servers")
                .and_then(toml_edit::Item::as_table_mut)
                .and_then(|t| t.remove(name));
            if removed.is_none() {
                return Err(ExtError::NotFound);
            }
            atomic_write_verified(&path, &doc.to_string(), backup.as_deref(), |t| {
                t.parse::<toml_edit::DocumentMut>().is_ok()
            })?;
        }
    }
    Ok(json!({
        "ok": true,
        "tool": spec.id,
        "name": name,
        "deleted": true,
    }))
}

/// Resolve an MCP server's full local spec (including env/headers) strictly from local disk config.
/// Used internally for secret preservation and health probes; NEVER returned over HTTP.
pub(crate) fn load_resolved_spec(
    roots: &ExtensionRoots,
    tool: &str,
    name: &str,
    scope: Option<&str>,
    project_path: Option<&str>,
) -> Result<ResolvedLocalSpec, ExtError> {
    let (_, path, format) = resolve_target_file(roots, tool, scope, project_path)?;
    if !path.exists() {
        return Err(ExtError::NotFound);
    }
    let text = fs::read_to_string(&path).map_err(|_| ExtError::IoFailed)?;
    match format {
        ConfigFormat::JsonMcpServers => parse_json_spec(&text, name, false),
        ConfigFormat::JsonZcodeNested => parse_json_spec(&text, name, true),
        ConfigFormat::TomlCodex => parse_toml_spec(&text, name),
    }
}

fn parse_json_spec(
    text: &str,
    name: &str,
    zcode_nested: bool,
) -> Result<ResolvedLocalSpec, ExtError> {
    let root: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|_| ExtError::ParseFailed)?;
    let obj = if zcode_nested {
        root.get("mcp")
            .and_then(|m| m.get("servers"))
            .and_then(Value::as_object)
            .and_then(|m| m.get(name))
    } else {
        root.get("mcpServers")
            .and_then(Value::as_object)
            .and_then(|m| m.get(name))
    }
    .and_then(Value::as_object)
    .ok_or(ExtError::NotFound)?;
    let url = obj
        .get("url")
        .or_else(|| obj.get("serverUrl"))
        .and_then(Value::as_str);
    let cmd = obj.get("command").and_then(Value::as_str);
    let (transport, target) = if let Some(u) = url {
        let kind = if obj.get("type").and_then(Value::as_str) == Some("sse") {
            "sse"
        } else {
            "http"
        };
        (kind.to_owned(), u.to_owned())
    } else if let Some(c) = cmd {
        ("stdio".to_owned(), c.to_owned())
    } else {
        return Err(ExtError::InvalidSpec);
    };
    let args = obj
        .get("args")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let env = json_string_map(obj.get("env"));
    let headers = json_string_map(obj.get("headers"));
    let cwd = obj
        .get("cwd")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    Ok(ResolvedLocalSpec {
        transport,
        target,
        args,
        env,
        headers,
        cwd,
    })
}

fn json_string_map(val: Option<&Value>) -> BTreeMap<String, String> {
    val.and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_toml_spec(text: &str, name: &str) -> Result<ResolvedLocalSpec, ExtError> {
    let root: toml::Value = toml::from_str(text).map_err(|_| ExtError::ParseFailed)?;
    let table = root
        .get("mcp_servers")
        .and_then(toml::Value::as_table)
        .and_then(|t| t.get(name))
        .and_then(toml::Value::as_table)
        .ok_or(ExtError::NotFound)?;
    let (transport, target) = if let Some(u) = table.get("url").and_then(toml::Value::as_str) {
        let kind = if table.get("type").and_then(toml::Value::as_str) == Some("sse") {
            "sse"
        } else {
            "http"
        };
        (kind.to_owned(), u.to_owned())
    } else if let Some(c) = table.get("command").and_then(toml::Value::as_str) {
        ("stdio".to_owned(), c.to_owned())
    } else {
        return Err(ExtError::InvalidSpec);
    };
    let args = table
        .get("args")
        .and_then(toml::Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(toml::Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let env = toml_string_map(table.get("env"));
    let headers = toml_string_map(table.get("http_headers").or_else(|| table.get("headers")));
    let cwd = table
        .get("cwd")
        .and_then(toml::Value::as_str)
        .map(ToOwned::to_owned);
    Ok(ResolvedLocalSpec {
        transport,
        target,
        args,
        env,
        headers,
        cwd,
    })
}

fn toml_string_map(val: Option<&toml::Value>) -> BTreeMap<String, String> {
    val.and_then(toml::Value::as_table)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}
