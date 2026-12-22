//! Local Skills discovery, `SKILL.md` read/edit with frontmatter preservation,
//! cross-tool copy distribution, and safe confirmed deletion (excluding `.system` / dot dirs).

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    ExtError, ExtensionRoots, SkillEntry, atomic_write_verified, backup_file, ensure_not_symlink,
    ensure_within_root,
};

const SKILL_TOOLS: [(&str, &str); 10] = [
    ("shared", "Shared (.agents)"),
    ("claude-code", "Claude Code"),
    ("codex", "Codex"),
    ("gemini", "Gemini CLI"),
    ("kimi-code", "Kimi Code"),
    ("dsh", "dsh"),
    ("omp", "Oh My Pi"),
    ("zcode", "ZCode"),
    ("antigravity", "Antigravity"),
    ("cursor", "Cursor"),
];

pub(crate) fn tool_skills_dir(home: &Path, tool: &str) -> Option<PathBuf> {
    match tool {
        "shared" => Some(home.join(".agents").join("skills")),
        "claude-code" => Some(home.join(".claude").join("skills")),
        "codex" => Some(home.join(".codex").join("skills")),
        "gemini" => Some(home.join(".gemini").join("skills")),
        "kimi-code" => Some(home.join(".kimi-code").join("skills")),
        "dsh" => Some(home.join(".dsh").join("skills")),
        "omp" => Some(home.join(".omp").join("agent").join("skills")),
        "zcode" => Some(home.join(".zcode").join("skills")),
        "antigravity" => Some(home.join(".gemini").join("antigravity").join("skills")),
        "cursor" => Some(home.join(".cursor").join("skills")),
        _ => None,
    }
}

pub(crate) fn valid_skill_dir_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-@+".contains(&b))
}

const RESOURCE_SUBDIRS: [&str; 12] = [
    "scripts",
    "references",
    "assets",
    "templates",
    "resources",
    "examples",
    "node_modules",
    "__pycache__",
    "dist",
    "build",
    "test",
    "tests",
];

const KNOWN_BUILTIN_SKILL_NAMES: [&str; 13] = [
    "create-statusline",
    "imagegen",
    "match-settings-to-the-task",
    "openai-docs",
    "review-agent",
    "skill-creator",
    "skill-installer",
    "create-skill",
    "create-grok-skill",
    "grok-skill-creator",
    "ctx-doctor",
    "ctx-stats",
    "ctx-upgrade",
];

fn codex_system_skill_names(home: &Path) -> std::collections::BTreeSet<String> {
    let mut names = std::collections::BTreeSet::new();
    for known in KNOWN_BUILTIN_SKILL_NAMES {
        names.insert(known.to_owned());
    }
    let sys_dir = home.join(".codex").join("skills").join(".system");
    if let Ok(entries) = fs::read_dir(sys_dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                if let Some(n) = entry.file_name().to_str() {
                    names.insert(n.to_owned());
                }
            }
        }
    }
    // Also exclude Codex marketplace/plugin cached skills that mirror into ~/.codex/skills
    for container in [
        home.join(".codex").join(".tmp").join("marketplaces"),
        home.join(".codex")
            .join(".tmp")
            .join("plugins")
            .join("plugins"),
    ] {
        let Ok(plugins) = fs::read_dir(container) else {
            continue;
        };
        for plug in plugins.flatten() {
            let skills_dir = plug.path().join("skills");
            let Ok(items) = fs::read_dir(skills_dir) else {
                continue;
            };
            for item in items.flatten() {
                if item.path().is_dir() {
                    if let Some(n) = item.file_name().to_str() {
                        names.insert(n.to_owned());
                    }
                }
            }
        }
    }
    names
}

fn is_builtin_skill_description(description: Option<&str>) -> bool {
    let Some(desc) = description.map(str::trim) else {
        return false;
    };
    let lower = desc.to_ascii_lowercase();
    lower.starts_with("interactively create a new grok skill")
        || lower.starts_with("create or update a codex skill")
        || lower.starts_with("install codex skills into $codex_home/skills")
}

/// Mirror legacy `readGeminiPluginStates` + `isDisabledOrBuiltinPlugin`:
/// filter out disabled plugins and agent built-in plugins (entries in `~/.gemini/config/config.json`
/// without marketplace provenance or external repository/homepage metadata).
fn read_gemini_plugin_states(plugins_dir: &Path) -> Option<serde_json::Map<String, Value>> {
    let cfg_path = plugins_dir.parent()?.join("config.json");
    let text = fs::read_to_string(cfg_path).ok()?;
    let doc: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    doc.get("plugins").and_then(Value::as_object).cloned()
}

fn is_disabled_or_builtin_gemini_plugin(
    plugins_dir: &Path,
    plugin_name: &str,
    states: Option<&serde_json::Map<String, Value>>,
) -> bool {
    let Some(states) = states else {
        return false;
    };
    let Some(st) = states.get(plugin_name).and_then(Value::as_object) else {
        return false;
    };
    if st.get("enabled").and_then(Value::as_bool) == Some(false) {
        return true;
    }
    if st.get("installedFrom").is_some_and(|v| !v.is_null())
        || st.get("installProvenance").is_some_and(|v| !v.is_null())
    {
        return false;
    }
    for rel in [
        Path::new(".claude-plugin").join("plugin.json"),
        PathBuf::from("plugin.json"),
    ] {
        let mf = plugins_dir.join(plugin_name).join(rel);
        if let Ok(text) = fs::read_to_string(&mf) {
            if let Ok(meta) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                let has_external = meta
                    .get("repository")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
                    || meta
                        .get("homepage")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty());
                if has_external {
                    return false;
                }
            }
        }
    }
    true
}

#[allow(clippy::too_many_lines)]
pub(crate) fn scan_all(roots: &ExtensionRoots) -> Vec<SkillEntry> {
    let mut skills = Vec::new();
    let mut seen: std::collections::BTreeSet<(String, String, String)> =
        std::collections::BTreeSet::new();
    let codex_sys_names = codex_system_skill_names(&roots.home);
    let shared_agents_dir = roots.home.join(".agents").join("skills");
    let cc_switch_skills_dir = roots.home.join(".cc-switch").join("skills");

    for (tool, label) in SKILL_TOOLS {
        if let Some(dir) = tool_skills_dir(&roots.home, tool) {
            collect_skills(
                tool,
                label,
                &dir,
                "global",
                None,
                &codex_sys_names,
                &shared_agents_dir,
                &cc_switch_skills_dir,
                &mut skills,
                &mut seen,
            );
        }
    }
    // CC Switch & ecosystem fallback skill directories
    let fallback_dirs: [(&str, &str, PathBuf); 4] = [
        (
            "shared",
            "Shared (.cc-switch)",
            cc_switch_skills_dir.clone(),
        ),
        (
            "kimi-code",
            "Kimi Code",
            roots.home.join(".kimi").join("skills"),
        ),
        (
            "omp",
            "Oh My Pi",
            roots.home.join(".pi").join("agent").join("skills"),
        ),
        ("cursor", "Cursor", roots.home.join(".grok").join("skills")),
    ];
    for (tool, label, dir) in fallback_dirs {
        collect_skills(
            tool,
            label,
            &dir,
            "global",
            None,
            &codex_sys_names,
            &shared_agents_dir,
            &cc_switch_skills_dir,
            &mut skills,
            &mut seen,
        );
    }

    // Project-level skill roots across authorized workspaces (mirroring legacy projectSkillRootsForDir;
    // never treat user home or filesystem root as a project).
    let home_canon = roots.home.canonicalize().ok();
    for proj in &roots.authorized_projects {
        if proj.parent().is_none() || home_canon.as_deref() == Some(proj.as_path()) {
            continue;
        }
        let proj_str = super::clean_display_path(proj);
        let proj_roots: [(&str, &str, PathBuf); 12] = [
            (
                "shared",
                "Shared (.agents)",
                proj.join(".agents").join("skills"),
            ),
            (
                "claude-code",
                "Claude Code",
                proj.join(".claude").join("skills"),
            ),
            ("codex", "Codex", proj.join(".codex").join("skills")),
            ("gemini", "Gemini CLI", proj.join(".gemini").join("skills")),
            (
                "kimi-code",
                "Kimi Code",
                proj.join(".kimi-code").join("skills"),
            ),
            ("dsh", "dsh", proj.join(".dsh").join("skills")),
            (
                "omp",
                "Oh My Pi",
                proj.join(".omp").join("agent").join("skills"),
            ),
            ("zcode", "ZCode", proj.join(".zcode").join("skills")),
            (
                "antigravity",
                "Antigravity",
                proj.join(".gemini").join("antigravity").join("skills"),
            ),
            ("cursor", "Cursor", proj.join(".cursor").join("skills")),
            ("cursor", "Grok Build", proj.join(".grok").join("skills")),
            (
                "shared",
                "GitHub Skills",
                proj.join(".github").join("skills"),
            ),
        ];
        for (tool, label, dir) in proj_roots {
            if dir.is_dir() {
                collect_skills(
                    tool,
                    label,
                    &dir,
                    "project",
                    Some(&proj_str),
                    &codex_sys_names,
                    &shared_agents_dir,
                    &cc_switch_skills_dir,
                    &mut skills,
                    &mut seen,
                );
            }
        }
        for (tool, label, cmd_dir) in [
            (
                "claude-code",
                "Claude Command",
                proj.join(".claude").join("commands"),
            ),
            (
                "cursor",
                "Cursor Command",
                proj.join(".cursor").join("commands"),
            ),
            (
                "cursor",
                "Grok Command",
                proj.join(".grok").join("commands"),
            ),
        ] {
            if cmd_dir.is_dir() {
                collect_commands(
                    tool,
                    label,
                    &cmd_dir,
                    "project",
                    Some(&proj_str),
                    &mut skills,
                );
            }
        }
    }

    // Global user slash commands
    collect_commands(
        "claude-code",
        "Claude Command",
        &roots.home.join(".claude").join("commands"),
        "plugin",
        None,
        &mut skills,
    );
    collect_commands(
        "cursor",
        "Cursor Command",
        &roots.home.join(".cursor").join("commands"),
        "plugin",
        None,
        &mut skills,
    );
    collect_commands(
        "cursor",
        "Grok Command",
        &roots.home.join(".grok").join("commands"),
        "plugin",
        None,
        &mut skills,
    );

    // User-installed plugin skills (filtering out disabled & agent built-in plugins!)
    collect_plugin_skills(
        "claude-code",
        "Claude Plugin",
        &roots.home.join(".claude").join("plugins"),
        false,
        &mut skills,
    );
    collect_plugin_skills(
        "antigravity",
        "Gemini Plugin",
        &roots.home.join(".gemini").join("config").join("plugins"),
        true,
        &mut skills,
    );

    skills.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.tool.cmp(b.tool))
    });
    skills
}

fn collect_commands(
    tool: &'static str,
    tool_label: &'static str,
    dir: &Path,
    scope: &'static str,
    project_path: Option<&str>,
    out: &mut Vec<SkillEntry>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let Some(stem) = fname.strip_suffix(".md") else {
            continue;
        };
        let (name, description) = parse_skill_frontmatter(&path, &format!("/{stem}"));
        out.push(SkillEntry {
            tool,
            tool_label,
            dir_name: format!("cmd:{stem}"),
            name,
            description,
            scope,
            project_path: project_path.map(ToOwned::to_owned),
            group_name: Some(tool_label.to_owned()),
            kind: "command",
            read_only: true,
            path: super::clean_display_path(&path),
        });
    }
}

fn collect_plugin_skills(
    tool: &'static str,
    tool_label: &'static str,
    plugins_dir: &Path,
    filter_gemini_builtins: bool,
    out: &mut Vec<SkillEntry>,
) {
    let Ok(plugins) = fs::read_dir(plugins_dir) else {
        return;
    };
    let gemini_states = if filter_gemini_builtins {
        read_gemini_plugin_states(plugins_dir)
    } else {
        None
    };
    for plug in plugins.flatten() {
        let Some(plugin_name) = plug.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if plugin_name.starts_with('.') {
            continue;
        }
        if filter_gemini_builtins
            && is_disabled_or_builtin_gemini_plugin(
                plugins_dir,
                &plugin_name,
                gemini_states.as_ref(),
            )
        {
            continue;
        }
        let skills_dir = plug.path().join("skills");
        let Ok(entries) = fs::read_dir(&skills_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(folder_name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
                continue;
            };
            if folder_name.starts_with('.') {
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
                dir_name: folder_name,
                name,
                description,
                scope: "plugin",
                project_path: None,
                group_name: Some(plugin_name.clone()),
                kind: "plugin",
                read_only: true,
                path: super::clean_display_path(&path),
            });
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_skills(
    tool: &'static str,
    tool_label: &'static str,
    dir: &Path,
    scope: &'static str,
    project_path: Option<&str>,
    codex_sys_names: &std::collections::BTreeSet<String>,
    shared_agents_dir: &Path,
    cc_switch_skills_dir: &Path,
    out: &mut Vec<SkillEntry>,
    seen: &mut std::collections::BTreeSet<(String, String, String)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let scope_key = project_path.unwrap_or(scope);
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(folder_name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        // Skip hidden / agent system folders (e.g. `.system`)
        if folder_name.starts_with('.') {
            continue;
        }
        let user_managed = tool == "shared"
            || shared_agents_dir.join(&folder_name).exists()
            || cc_switch_skills_dir.join(&folder_name).exists();
        // Skip agent built-in / marketplace plugin skills unless explicitly managed in ~/.agents/skills or ~/.cc-switch/skills
        if scope == "global" && !user_managed && codex_sys_names.contains(&folder_name) {
            continue;
        }
        // Follow symlinks safely during read-only discovery (CC Switch / npx skills / .agents symlinks).
        if !path.is_dir() {
            continue;
        }
        let skill_md = path.join("SKILL.md");
        let is_symlink = entry.file_type().is_ok_and(|ft| ft.is_symlink());
        if skill_md.is_file() {
            let (name, description, disable_model_invocation) =
                parse_skill_frontmatter_full(&skill_md, &folder_name);
            if scope == "global"
                && !user_managed
                && (disable_model_invocation
                    || is_builtin_skill_description(description.as_deref()))
            {
                continue;
            }
            if !seen.insert((scope_key.to_owned(), tool.to_owned(), folder_name.clone())) {
                continue;
            }
            out.push(SkillEntry {
                tool,
                tool_label,
                dir_name: folder_name.clone(),
                name,
                description,
                scope,
                project_path: project_path.map(ToOwned::to_owned),
                group_name: None,
                kind: "skill",
                read_only: is_symlink || scope == "project",
                path: super::clean_display_path(&path),
            });
            // Also discover nested sub-skills inside a parent skill pack (e.g. kubai-icons/styles/duotone)
            collect_nested_skills(
                tool,
                tool_label,
                &path,
                &folder_name,
                scope,
                project_path,
                2,
                out,
                seen,
            );
        } else {
            // Container folder holding a bundle of sub-skills (e.g. `my-pack/skill-a/SKILL.md`)
            collect_nested_skills(
                tool,
                tool_label,
                &path,
                &folder_name,
                scope,
                project_path,
                2,
                out,
                seen,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_nested_skills(
    tool: &'static str,
    tool_label: &'static str,
    parent_dir: &Path,
    group_root: &str,
    scope: &'static str,
    project_path: Option<&str>,
    depth_left: u8,
    out: &mut Vec<SkillEntry>,
    seen: &mut std::collections::BTreeSet<(String, String, String)>,
) {
    if depth_left == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(parent_dir) else {
        return;
    };
    let scope_key = project_path.unwrap_or(scope);
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(sub_name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if sub_name.starts_with('.')
            || RESOURCE_SUBDIRS
                .iter()
                .any(|r| r.eq_ignore_ascii_case(&sub_name))
        {
            continue;
        }
        if !path.is_dir() {
            continue;
        }
        let skill_md = path.join("SKILL.md");
        if skill_md.is_file() {
            let nested_id = format!("{group_root}/{sub_name}");
            if !seen.insert((scope_key.to_owned(), tool.to_owned(), nested_id.clone())) {
                continue;
            }
            let (name, description) = parse_skill_frontmatter(&skill_md, &sub_name);
            out.push(SkillEntry {
                tool,
                tool_label,
                dir_name: nested_id,
                name,
                description,
                scope: if scope == "project" {
                    "project"
                } else {
                    "plugin"
                },
                project_path: project_path.map(ToOwned::to_owned),
                group_name: Some(group_root.to_owned()),
                kind: "nested",
                read_only: true,
                path: super::clean_display_path(&path),
            });
        } else {
            collect_nested_skills(
                tool,
                tool_label,
                &path,
                group_root,
                scope,
                project_path,
                depth_left - 1,
                out,
                seen,
            );
        }
    }
}

fn parse_skill_frontmatter(path: &Path, fallback_name: &str) -> (String, Option<String>) {
    let (name, description, _) = parse_skill_frontmatter_full(path, fallback_name);
    (name, description)
}

fn parse_skill_frontmatter_full(
    path: &Path,
    fallback_name: &str,
) -> (String, Option<String>, bool) {
    let Ok(text) = fs::read_to_string(path) else {
        return (fallback_name.to_owned(), None, false);
    };
    let (name, description) = extract_frontmatter_fields(&text, fallback_name);
    let disable_model_invocation = has_disable_model_invocation(&text);
    (name, description, disable_model_invocation)
}

fn has_disable_model_invocation(text: &str) -> bool {
    let trimmed = text.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed
        .strip_prefix("---\r\n")
        .or_else(|| trimmed.strip_prefix("---\n"))
    else {
        return false;
    };
    let Some((header, _)) = rest.split_once("\n---") else {
        return false;
    };
    header.lines().any(|line| {
        let trimmed = line.trim();
        let Some((k, v)) = trimmed.split_once(':') else {
            return false;
        };
        k.trim().eq_ignore_ascii_case("disable-model-invocation")
            && v.trim().eq_ignore_ascii_case("true")
    })
}

fn extract_frontmatter_fields(text: &str, fallback_name: &str) -> (String, Option<String>) {
    let trimmed = text.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed
        .strip_prefix("---\r\n")
        .or_else(|| trimmed.strip_prefix("---\n"))
    else {
        return (fallback_name.to_owned(), None);
    };
    let Some((header, _)) = rest.split_once("\n---") else {
        return (fallback_name.to_owned(), None);
    };
    let lines: Vec<&str> = header.lines().map(|l| l.trim_end_matches('\r')).collect();
    let mut name = fallback_name.to_owned();
    let mut description: Option<String> = None;
    let mut i = 0_usize;
    while i < lines.len() {
        let raw = lines[i];
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || raw.starts_with(' ')
            || raw.starts_with('\t')
        {
            i += 1;
            continue;
        }
        let Some((key_raw, val_raw)) = trimmed.split_once(':') else {
            i += 1;
            continue;
        };
        let key = key_raw.trim();
        let val = val_raw.trim();
        let is_block_scalar = matches!(val, ">" | ">-" | ">+" | "|" | "|-" | "|+");
        let resolved_val = if is_block_scalar {
            let literal = val.starts_with('|');
            let mut block_lines: Vec<String> = Vec::new();
            let mut base_indent: Option<usize> = None;
            i += 1;
            while i < lines.len() {
                let sub = lines[i];
                if sub.trim().is_empty() {
                    block_lines.push(String::new());
                    i += 1;
                    continue;
                }
                let indent = sub.len() - sub.trim_start_matches([' ', '\t']).len();
                if indent == 0 {
                    break;
                }
                let min_indent = *base_indent.get_or_insert(indent);
                if indent < min_indent {
                    break;
                }
                block_lines.push(sub[min_indent.min(sub.len())..].to_owned());
                i += 1;
            }
            while block_lines.last().is_some_and(|l| l.trim().is_empty()) {
                block_lines.pop();
            }
            if literal {
                block_lines.join("\n").trim().to_owned()
            } else {
                let mut paragraphs = Vec::new();
                let mut cur = Vec::new();
                for bl in block_lines {
                    if bl.trim().is_empty() {
                        if !cur.is_empty() {
                            paragraphs.push(cur.join(" "));
                            cur.clear();
                        }
                    } else {
                        cur.push(bl.trim().to_owned());
                    }
                }
                if !cur.is_empty() {
                    paragraphs.push(cur.join(" "));
                }
                paragraphs.join("\n\n").trim().to_owned()
            }
        } else {
            i += 1;
            val.trim_matches(['"', '\'']).trim().to_owned()
        };

        if !resolved_val.is_empty() {
            if key == "name" {
                name = resolved_val;
            } else if key == "description" {
                description = Some(resolved_val);
            }
        }
    }
    (name, description)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDetail {
    pub tool: String,
    pub dir_name: String,
    pub name: String,
    pub description: Option<String>,
    pub read_only: bool,
    pub content: String,
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSavePayload {
    pub tool: String,
    pub dir_name: String,
    /// Full markdown content (if provided, written directly after checking frontmatter).
    #[serde(default)]
    pub content: Option<String>,
    /// Optional structured overrides that update frontmatter while preserving unknown keys.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDistributePayload {
    pub source_tool: String,
    pub dir_name: String,
    pub target_tools: Vec<String>,
    #[serde(default)]
    pub overwrite: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDeletePayload {
    pub tool: String,
    pub dir_name: String,
    #[serde(default)]
    pub confirm: bool,
}

#[cfg(test)]
pub(crate) fn read_skill_content(
    roots: &ExtensionRoots,
    tool: &str,
    dir_name: &str,
) -> Result<SkillDetail, ExtError> {
    read_skill_content_with_path(roots, tool, dir_name, None)
}

fn normalize_compare_path(raw: &str) -> String {
    let stripped = raw
        .trim()
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| raw.trim().strip_prefix(r"\\?\").map(ToOwned::to_owned))
        .unwrap_or_else(|| raw.trim().to_owned());
    let unified = stripped.replace('\\', "/").trim_end_matches('/').to_owned();
    if cfg!(windows) {
        unified.to_ascii_lowercase()
    } else {
        unified
    }
}

fn authorized_skill_roots(roots: &ExtensionRoots) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    for (tool, _) in SKILL_TOOLS {
        if let Some(dir) = tool_skills_dir(&roots.home, tool) {
            dirs.push(dir);
        }
    }
    dirs.push(roots.home.join(".cc-switch").join("skills"));
    dirs.push(roots.home.join(".kimi").join("skills"));
    dirs.push(roots.home.join(".pi").join("agent").join("skills"));
    dirs.push(roots.home.join(".grok").join("skills"));
    dirs.push(roots.home.join(".claude").join("commands"));
    dirs.push(roots.home.join(".cursor").join("commands"));
    dirs.push(roots.home.join(".grok").join("commands"));
    dirs.push(roots.home.join(".claude").join("plugins"));
    dirs.push(roots.home.join(".gemini").join("config").join("plugins"));

    let home_canon = roots.home.canonicalize().ok();
    for proj in &roots.authorized_projects {
        if proj.parent().is_none() || home_canon.as_deref() == Some(proj.as_path()) {
            continue;
        }
        for rel in [
            ".agents/skills",
            ".claude/skills",
            ".codex/skills",
            ".gemini/skills",
            ".kimi-code/skills",
            ".dsh/skills",
            ".omp/agent/skills",
            ".zcode/skills",
            ".gemini/antigravity/skills",
            ".cursor/skills",
            ".grok/skills",
            ".github/skills",
            ".claude/commands",
            ".cursor/commands",
            ".grok/commands",
        ] {
            dirs.push(proj.join(rel));
        }
    }
    dirs
}

fn ensure_within_authorized_skill_roots(
    roots: &ExtensionRoots,
    target: &Path,
) -> Result<(), ExtError> {
    let target_canon = target.canonicalize().map_err(|_| ExtError::IoFailed)?;
    for root in authorized_skill_roots(roots) {
        let Ok(root_canon) = root.canonicalize() else {
            continue;
        };
        if target_canon.starts_with(&root_canon) {
            return Ok(());
        }
    }
    Err(ExtError::PathEscape)
}

pub(crate) fn read_skill_content_with_path(
    roots: &ExtensionRoots,
    tool: &str,
    dir_name: &str,
    requested_path: Option<&str>,
) -> Result<SkillDetail, ExtError> {
    let req_norm = requested_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_compare_path);

    if req_norm.is_none() {
        match read_skill_content_direct(roots, tool, dir_name) {
            Ok(detail) => return Ok(detail),
            Err(ExtError::NotFound) => {}
            Err(err) => return Err(err),
        }
    }

    // Resolve strictly against the discovered local skills allowlist (covers project-level,
    // fallback directories like ~/.cc-switch/skills, plugins, nested packs, and slash commands).
    let discovered = scan_all(roots);
    let matched = discovered.into_iter().find(|entry| {
        if entry.tool != tool || entry.dir_name != dir_name {
            return false;
        }
        match &req_norm {
            Some(want) => normalize_compare_path(&entry.path) == *want,
            None => true,
        }
    });

    if let Some(entry) = matched {
        let entry_path = PathBuf::from(&entry.path);
        ensure_not_symlink(&entry_path)?;
        let md_path = if entry_path.is_file() {
            entry_path
        } else {
            entry_path.join("SKILL.md")
        };
        if !md_path.is_file() {
            return Err(ExtError::NotFound);
        }
        ensure_not_symlink(&md_path)?;
        ensure_within_authorized_skill_roots(roots, &md_path)?;
        let content = fs::read_to_string(&md_path).map_err(|_| ExtError::IoFailed)?;
        let (name, description) = extract_frontmatter_fields(&content, &entry.name);
        return Ok(SkillDetail {
            tool: entry.tool.to_owned(),
            dir_name: entry.dir_name,
            name,
            description: description.or(entry.description),
            read_only: entry.read_only,
            content,
            path: super::clean_display_path(&md_path),
        });
    }

    if req_norm.is_some() {
        return Err(ExtError::NotFound);
    }
    read_skill_content_direct(roots, tool, dir_name)
}

fn read_skill_content_direct(
    roots: &ExtensionRoots,
    tool: &str,
    dir_name: &str,
) -> Result<SkillDetail, ExtError> {
    if dir_name.is_empty()
        || dir_name.contains("..")
        || dir_name.contains('/')
        || dir_name.contains('\\')
    {
        return Err(ExtError::InvalidName);
    }
    if tool == "claude-code" {
        if let Some(stem) = dir_name.strip_prefix("cmd:") {
            if stem.is_empty() || stem.contains("..") || stem.contains('/') || stem.contains('\\') {
                return Err(ExtError::InvalidName);
            }
            let cmd_root = roots.home.join(".claude").join("commands");
            let cmd_md = cmd_root.join(format!("{stem}.md"));
            ensure_not_symlink(&cmd_md)?;
            if !cmd_md.is_file() {
                return Err(ExtError::NotFound);
            }
            let root_canon = cmd_root.canonicalize().map_err(|_| ExtError::IoFailed)?;
            ensure_within_root(&root_canon, &cmd_md)?;
            let content = fs::read_to_string(&cmd_md).map_err(|_| ExtError::IoFailed)?;
            let (name, description) = extract_frontmatter_fields(&content, &format!("/{stem}"));
            return Ok(SkillDetail {
                tool: tool.to_owned(),
                dir_name: dir_name.to_owned(),
                name,
                description,
                read_only: true,
                content,
                path: cmd_md.display().to_string(),
            });
        }
    }
    let base = tool_skills_dir(&roots.home, tool).ok_or(ExtError::UnsupportedTool)?;
    let skill_dir = base.join(dir_name);
    ensure_not_symlink(&skill_dir)?;
    let skill_md = skill_dir.join("SKILL.md");
    ensure_not_symlink(&skill_md)?;
    if skill_md.is_file() {
        if base.exists() {
            let base_canon = base.canonicalize().map_err(|_| ExtError::IoFailed)?;
            ensure_within_root(&base_canon, &skill_md)?;
        }
        let content = fs::read_to_string(&skill_md).map_err(|_| ExtError::IoFailed)?;
        let (name, description) = extract_frontmatter_fields(&content, dir_name);
        return Ok(SkillDetail {
            tool: tool.to_owned(),
            dir_name: dir_name.to_owned(),
            name,
            description,
            read_only: dir_name.starts_with('.'),
            content,
            path: skill_md.display().to_string(),
        });
    }
    let plugin_root = match tool {
        "claude-code" => Some(roots.home.join(".claude").join("plugins")),
        "antigravity" => Some(roots.home.join(".gemini").join("config").join("plugins")),
        _ => None,
    };
    if let Some(plugins_dir) = plugin_root {
        if let Ok(plugins) = fs::read_dir(&plugins_dir) {
            let root_canon = plugins_dir.canonicalize().map_err(|_| ExtError::IoFailed)?;
            for plug in plugins.flatten() {
                let candidate = plug.path().join("skills").join(dir_name).join("SKILL.md");
                if candidate.is_file() {
                    ensure_not_symlink(&candidate)?;
                    ensure_within_root(&root_canon, &candidate)?;
                    let content = fs::read_to_string(&candidate).map_err(|_| ExtError::IoFailed)?;
                    let (name, description) = extract_frontmatter_fields(&content, dir_name);
                    return Ok(SkillDetail {
                        tool: tool.to_owned(),
                        dir_name: dir_name.to_owned(),
                        name,
                        description,
                        read_only: true,
                        content,
                        path: candidate.display().to_string(),
                    });
                }
            }
        }
    }
    Err(ExtError::NotFound)
}

/// Update `name` / `description` / body while preserving any existing custom frontmatter keys.
fn merge_frontmatter_and_body(
    existing: Option<&str>,
    fallback_name: &str,
    name_override: Option<&str>,
    desc_override: Option<&str>,
    body_override: Option<&str>,
) -> String {
    let mut header_lines: Vec<String> = Vec::new();
    let mut existing_body = String::new();

    if let Some(raw) = existing {
        let trimmed = raw.trim_start_matches('\u{feff}');
        if let Some(rest) = trimmed
            .strip_prefix("---\r\n")
            .or_else(|| trimmed.strip_prefix("---\n"))
        {
            if let Some((hdr, tail)) = rest.split_once("\n---") {
                header_lines = hdr.lines().map(ToOwned::to_owned).collect();
                tail.trim_start_matches('\r')
                    .trim_start_matches('\n')
                    .clone_into(&mut existing_body);
            } else {
                trimmed.clone_into(&mut existing_body);
            }
        } else {
            trimmed.clone_into(&mut existing_body);
        }
    }

    let upsert_key = |lines: &mut Vec<String>, key: &str, value: &str| {
        let prefix = format!("{key}:");
        let rendered = format!("{key}: {}", value.replace(['\r', '\n'], " ").trim());
        if let Some(slot) = lines
            .iter_mut()
            .find(|l| l.trim_start().starts_with(&prefix))
        {
            *slot = rendered;
        } else {
            lines.push(rendered);
        }
    };

    if let Some(name) = name_override.map(str::trim).filter(|s| !s.is_empty()) {
        upsert_key(&mut header_lines, "name", name);
    } else if !header_lines
        .iter()
        .any(|l| l.trim_start().starts_with("name:"))
    {
        upsert_key(&mut header_lines, "name", fallback_name);
    }
    if let Some(desc) = desc_override.map(str::trim) {
        if !desc.is_empty() {
            upsert_key(&mut header_lines, "description", desc);
        }
    }

    let body = body_override.map_or(existing_body, ToOwned::to_owned);
    let mut out = String::from("---\n");
    for line in header_lines {
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str("---\n\n");
    out.push_str(body.trim_start_matches(['\r', '\n']));
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

pub(crate) fn save_skill(
    roots: &ExtensionRoots,
    payload: &SkillSavePayload,
) -> Result<Value, ExtError> {
    let dir_name = payload.dir_name.trim();
    if !valid_skill_dir_name(dir_name) {
        return Err(ExtError::InvalidName);
    }
    let base = tool_skills_dir(&roots.home, &payload.tool).ok_or(ExtError::UnsupportedTool)?;
    fs::create_dir_all(&base).map_err(|_| ExtError::IoFailed)?;
    ensure_not_symlink(&base)?;
    let base_canon = base.canonicalize().map_err(|_| ExtError::IoFailed)?;

    let skill_dir = base.join(dir_name);
    ensure_not_symlink(&skill_dir)?;
    fs::create_dir_all(&skill_dir).map_err(|_| ExtError::IoFailed)?;
    ensure_within_root(&base_canon, &skill_dir)?;

    let skill_md = skill_dir.join("SKILL.md");
    ensure_not_symlink(&skill_md)?;
    let existing = fs::read_to_string(&skill_md).ok();

    let next_content = if let Some(raw) = payload.content.as_deref() {
        raw.to_owned()
    } else {
        merge_frontmatter_and_body(
            existing.as_deref(),
            dir_name,
            payload.name.as_deref(),
            payload.description.as_deref(),
            payload.body.as_deref(),
        )
    };
    if next_content.len() > 512 * 1024 {
        return Err(ExtError::InvalidSpec);
    }

    let backup = backup_file(
        &roots.data_dir,
        &format!("skill_{}", payload.tool),
        &skill_md,
    )?;
    atomic_write_verified(&skill_md, &next_content, backup.as_deref(), |written| {
        !written.is_empty()
    })?;
    let (name, description) = extract_frontmatter_fields(&next_content, dir_name);
    Ok(json!({
        "ok": true,
        "tool": payload.tool,
        "dirName": dir_name,
        "name": name,
        "description": description,
        "path": skill_md.display().to_string(),
    }))
}

const MAX_SKILL_IMPORT_FILES: usize = 256;
const MAX_SKILL_IMPORT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SKILL_IMPORT_DEPTH: usize = 8;

fn copy_skill_dir_safe(
    src: &Path,
    dst: &Path,
    depth: usize,
    files: &mut usize,
    bytes: &mut u64,
) -> Result<(), ExtError> {
    if depth > MAX_SKILL_IMPORT_DEPTH {
        return Err(ExtError::InvalidSpec);
    }
    ensure_not_symlink(src)?;
    fs::create_dir_all(dst).map_err(|_| ExtError::IoFailed)?;
    ensure_not_symlink(dst)?;
    let entries = fs::read_dir(src).map_err(|_| ExtError::IoFailed)?;
    for entry in entries.flatten() {
        let from = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            return Err(ExtError::SymlinkRejected);
        }
        let to = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_skill_dir_safe(&from, &to, depth + 1, files, bytes)?;
        } else if ft.is_file() {
            *files = files.saturating_add(1);
            if *files > MAX_SKILL_IMPORT_FILES {
                return Err(ExtError::InvalidSpec);
            }
            let size = entry.metadata().map_or(0, |m| m.len());
            *bytes = bytes.saturating_add(size);
            if *bytes > MAX_SKILL_IMPORT_BYTES {
                return Err(ExtError::InvalidSpec);
            }
            fs::copy(&from, &to).map_err(|_| ExtError::IoFailed)?;
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportPayload {
    pub source_path: String,
    #[serde(default = "default_shared_tool")]
    pub target_tool: String,
    #[serde(default)]
    pub dir_name: Option<String>,
    #[serde(default)]
    pub overwrite: bool,
}

fn default_shared_tool() -> String {
    "shared".to_owned()
}

pub(crate) fn import_skill_dir(
    roots: &ExtensionRoots,
    payload: &SkillImportPayload,
) -> Result<Value, ExtError> {
    let raw_src = payload.source_path.trim();
    if raw_src.is_empty() {
        return Err(ExtError::InvalidSpec);
    }
    let src_dir = PathBuf::from(raw_src);
    if !src_dir.is_absolute() || !src_dir.is_dir() {
        return Err(ExtError::NotFound);
    }
    ensure_not_symlink(&src_dir)?;
    let src_skill_md = src_dir.join("SKILL.md");
    ensure_not_symlink(&src_skill_md)?;
    if !src_skill_md.is_file() {
        return Err(ExtError::InvalidSpec);
    }
    let src_canon = src_dir.canonicalize().map_err(|_| ExtError::IoFailed)?;
    let inferred = src_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_owned();
    let dir_name = payload
        .dir_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&inferred);
    if !valid_skill_dir_name(dir_name) {
        return Err(ExtError::InvalidName);
    }
    let dst_base =
        tool_skills_dir(&roots.home, &payload.target_tool).ok_or(ExtError::UnsupportedTool)?;
    fs::create_dir_all(&dst_base).map_err(|_| ExtError::IoFailed)?;
    ensure_not_symlink(&dst_base)?;
    let dst_canon = dst_base.canonicalize().map_err(|_| ExtError::IoFailed)?;
    let dst_dir = dst_base.join(dir_name);
    if dst_canon.join(dir_name).starts_with(&src_canon) {
        return Err(ExtError::InvalidSpec);
    }
    ensure_not_symlink(&dst_dir)?;
    if dst_dir.exists() {
        if !payload.overwrite {
            return Err(ExtError::Conflict);
        }
        ensure_within_root(&dst_canon, &dst_dir)?;
        let _ = backup_file(
            &roots.data_dir,
            &format!("skill_{}", payload.target_tool),
            &dst_dir.join("SKILL.md"),
        )?;
    }
    let mut copied_files = 0_usize;
    let mut copied_bytes = 0_u64;
    copy_skill_dir_safe(&src_dir, &dst_dir, 0, &mut copied_files, &mut copied_bytes)?;
    ensure_within_root(&dst_canon, &dst_dir)?;
    let (name, description) = parse_skill_frontmatter(&dst_dir.join("SKILL.md"), dir_name);
    Ok(json!({
        "ok": true,
        "tool": payload.target_tool,
        "dirName": dir_name,
        "name": name,
        "description": description,
        "path": dst_dir.display().to_string(),
    }))
}

pub(crate) fn distribute_skill(
    roots: &ExtensionRoots,
    payload: &SkillDistributePayload,
) -> Result<Value, ExtError> {
    let dir_name = payload.dir_name.trim();
    if !valid_skill_dir_name(dir_name) {
        return Err(ExtError::InvalidName);
    }
    let src_base =
        tool_skills_dir(&roots.home, &payload.source_tool).ok_or(ExtError::UnsupportedTool)?;
    let src_dir = src_base.join(dir_name);
    ensure_not_symlink(&src_dir)?;
    if !src_dir.join("SKILL.md").is_file() {
        return Err(ExtError::NotFound);
    }
    let mut copied_to = Vec::new();
    for target_tool in &payload.target_tools {
        if target_tool == &payload.source_tool {
            continue;
        }
        let dst_base =
            tool_skills_dir(&roots.home, target_tool).ok_or(ExtError::UnsupportedTool)?;
        fs::create_dir_all(&dst_base).map_err(|_| ExtError::IoFailed)?;
        ensure_not_symlink(&dst_base)?;
        let dst_canon = dst_base.canonicalize().map_err(|_| ExtError::IoFailed)?;
        let dst_dir = dst_base.join(dir_name);
        ensure_not_symlink(&dst_dir)?;
        if dst_dir.exists() {
            if !payload.overwrite {
                return Err(ExtError::Conflict);
            }
            ensure_within_root(&dst_canon, &dst_dir)?;
            let _ = backup_file(
                &roots.data_dir,
                &format!("skill_{target_tool}"),
                &dst_dir.join("SKILL.md"),
            )?;
        }
        let mut files = 0usize;
        let mut bytes = 0u64;
        copy_skill_dir_safe(&src_dir, &dst_dir, 0, &mut files, &mut bytes)?;
        ensure_within_root(&dst_canon, &dst_dir)?;
        copied_to.push(target_tool.clone());
    }
    Ok(json!({
        "ok": true,
        "dirName": dir_name,
        "sourceTool": payload.source_tool,
        "copiedTo": copied_to,
    }))
}

pub(crate) fn delete_skill(
    roots: &ExtensionRoots,
    payload: &SkillDeletePayload,
) -> Result<Value, ExtError> {
    let dir_name = payload.dir_name.trim();
    if !valid_skill_dir_name(dir_name) {
        return Err(ExtError::InvalidName);
    }
    let base = tool_skills_dir(&roots.home, &payload.tool).ok_or(ExtError::UnsupportedTool)?;
    if !base.exists() {
        return Err(ExtError::NotFound);
    }
    let base_canon = base.canonicalize().map_err(|_| ExtError::IoFailed)?;
    let skill_dir = base.join(dir_name);
    ensure_not_symlink(&skill_dir)?;
    if !skill_dir.is_dir() {
        return Err(ExtError::NotFound);
    }
    ensure_within_root(&base_canon, &skill_dir)?;
    let _ = backup_file(
        &roots.data_dir,
        &format!("skill_del_{}", payload.tool),
        &skill_dir.join("SKILL.md"),
    )?;
    fs::remove_dir_all(&skill_dir).map_err(|_| ExtError::IoFailed)?;
    Ok(json!({
        "ok": true,
        "tool": payload.tool,
        "dirName": dir_name,
        "deleted": true,
    }))
}
