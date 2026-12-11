//! Read-only discovery of local MCP server configurations and installed Skills across AI tools.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    pub tool: &'static str,
    pub tool_label: &'static str,
    pub name: String,
    pub transport: &'static str,
    pub target: String,
    pub args: Vec<String>,
    pub env_keys: Vec<String>,
    pub disabled: bool,
    pub source_file: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub tool: &'static str,
    pub tool_label: &'static str,
    pub name: String,
    pub description: Option<String>,
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsInventory {
    pub mcp_servers: Vec<McpServerEntry>,
    pub skills: Vec<SkillEntry>,
}

#[must_use]
pub fn scan_local_extensions() -> ExtensionsInventory {
    let Some(home) = dirs::home_dir() else {
        return ExtensionsInventory {
            mcp_servers: Vec::new(),
            skills: Vec::new(),
        };
    };

    let mut mcp_servers = Vec::new();
    let json_sources: [(&'static str, &'static str, PathBuf); 5] = [
        ("claude-code", "Claude Code", home.join(".claude.json")),
        (
            "claude-code",
            "Claude Code",
            home.join(".claude/settings.json"),
        ),
        ("kimi-code", "Kimi Code", home.join(".kimi-code/mcp.json")),
        ("cursor", "Cursor", home.join(".cursor/mcp.json")),
        (
            "antigravity",
            "Antigravity",
            home.join(".gemini/antigravity/mcp_config.json"),
        ),
    ];
    for (tool, label, path) in json_sources {
        collect_json_mcp(tool, label, &path, &mut mcp_servers);
    }
    collect_codex_toml_mcp(&home.join(".codex/config.toml"), &mut mcp_servers);

    let mut skills = Vec::new();
    let skill_dirs: [(&'static str, &'static str, PathBuf); 6] = [
        ("shared", "Shared (.agents)", home.join(".agents/skills")),
        ("claude-code", "Claude Code", home.join(".claude/skills")),
        ("codex", "Codex", home.join(".codex/skills")),
        ("kimi-code", "Kimi Code", home.join(".kimi-code/skills")),
        ("cursor", "Cursor", home.join(".cursor/skills")),
        (
            "antigravity",
            "Antigravity",
            home.join(".gemini/antigravity/skills"),
        ),
    ];
    for (tool, label, dir) in skill_dirs {
        collect_skills(tool, label, &dir, &mut skills);
    }
    skills.sort_by_key(|a| a.name.to_lowercase());

    ExtensionsInventory {
        mcp_servers,
        skills,
    }
}

fn collect_json_mcp(
    tool: &'static str,
    tool_label: &'static str,
    path: &Path,
    out: &mut Vec<McpServerEntry>,
) {
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    let Ok(root) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        return;
    };
    let Some(servers) = root.get("mcpServers").and_then(Value::as_object) else {
        return;
    };
    let source_file = path.display().to_string();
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
        // Mask env values: return only environment variable key names.
        let mut env_keys: Vec<String> = obj
            .get("env")
            .and_then(Value::as_object)
            .map(|env| env.keys().cloned().collect())
            .unwrap_or_default();
        env_keys.sort();
        let disabled = obj
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || obj.get("enabled").and_then(Value::as_bool) == Some(false);
        out.push(McpServerEntry {
            tool,
            tool_label,
            name: name.clone(),
            transport,
            target,
            args,
            env_keys,
            disabled,
            source_file: source_file.clone(),
        });
    }
}

fn collect_codex_toml_mcp(path: &Path, out: &mut Vec<McpServerEntry>) {
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    let Ok(root) = toml::from_str::<toml::Value>(&text) else {
        return;
    };
    let Some(servers) = root.get("mcp_servers").and_then(toml::Value::as_table) else {
        return;
    };
    let source_file = path.display().to_string();
    for (name, cfg) in servers {
        let Some(table) = cfg.as_table() else {
            continue;
        };
        let (transport, target) = if let Some(url) = table.get("url").and_then(toml::Value::as_str)
        {
            ("http", url.to_owned())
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
        let disabled = table.get("enabled").and_then(toml::Value::as_bool) == Some(false);
        out.push(McpServerEntry {
            tool: "codex",
            tool_label: "Codex",
            name: name.clone(),
            transport,
            target,
            args,
            env_keys,
            disabled,
            source_file: source_file.clone(),
        });
    }
}

fn collect_skills(
    tool: &'static str,
    tool_label: &'static str,
    dir: &Path,
    out: &mut Vec<SkillEntry>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(folder_name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if folder_name.starts_with('.') {
            continue;
        }
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let skill_md = path.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        let (name, description) = parse_skill_frontmatter(&skill_md, &folder_name);
        out.push(SkillEntry {
            tool,
            tool_label,
            name,
            description,
            path: path.display().to_string(),
        });
    }
}

fn parse_skill_frontmatter(path: &Path, fallback_name: &str) -> (String, Option<String>) {
    let Ok(text) = fs::read_to_string(path) else {
        return (fallback_name.to_owned(), None);
    };
    let trimmed = text.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed.strip_prefix("---") else {
        return (fallback_name.to_owned(), None);
    };
    let Some((header, _)) = rest.split_once("\n---") else {
        return (fallback_name.to_owned(), None);
    };
    let mut name = fallback_name.to_owned();
    let mut description = None;
    for line in header.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("name:") {
            let cleaned = val.trim().trim_matches(['"', '\'']);
            if !cleaned.is_empty() {
                cleaned.clone_into(&mut name);
            }
        } else if let Some(val) = trimmed.strip_prefix("description:") {
            let cleaned = val.trim().trim_matches(['"', '\'']);
            if !cleaned.is_empty() {
                description = Some(cleaned.to_owned());
            }
        }
    }
    (name, description)
}
