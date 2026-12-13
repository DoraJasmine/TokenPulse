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

pub(crate) fn scan_all(roots: &ExtensionRoots) -> Vec<SkillEntry> {
    let mut skills = Vec::new();
    let mut seen: std::collections::BTreeSet<(String, String)> = std::collections::BTreeSet::new();
    for (tool, label) in SKILL_TOOLS {
        if let Some(dir) = tool_skills_dir(&roots.home, tool) {
            collect_skills(tool, label, &dir, &mut skills, &mut seen);
        }
    }
    // CC Switch & ecosystem fallback skill directories (read-only discovery / shared aliases)
    let fallback_dirs: [(&str, &str, PathBuf); 4] = [
        (
            "shared",
            "Shared (.cc-switch)",
            roots.home.join(".cc-switch").join("skills"),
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
        collect_skills(tool, label, &dir, &mut skills, &mut seen);
    }

    collect_commands(
        "claude-code",
        "Claude Command",
        &roots.home.join(".claude").join("commands"),
        &mut skills,
    );
    collect_commands(
        "cursor",
        "Cursor Command",
        &roots.home.join(".cursor").join("commands"),
        &mut skills,
    );
    collect_commands(
        "cursor",
        "Grok Command",
        &roots.home.join(".grok").join("commands"),
        &mut skills,
    );
    collect_plugin_skills(
        "claude-code",
        "Claude Plugin",
        &roots.home.join(".claude").join("plugins"),
        &mut skills,
    );
    collect_plugin_skills(
        "antigravity",
        "Gemini Plugin",
        &roots.home.join(".gemini").join("config").join("plugins"),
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
            kind: "command",
            read_only: true,
            path: path.display().to_string(),
        });
    }
}

fn collect_plugin_skills(
    tool: &'static str,
    tool_label: &'static str,
    plugins_dir: &Path,
    out: &mut Vec<SkillEntry>,
) {
    let Ok(plugins) = fs::read_dir(plugins_dir) else {
        return;
    };
    for plug in plugins.flatten() {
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
                kind: "plugin",
                read_only: true,
                path: path.display().to_string(),
            });
        }
    }
}

fn collect_skills(
    tool: &'static str,
    tool_label: &'static str,
    dir: &Path,
    out: &mut Vec<SkillEntry>,
    seen: &mut std::collections::BTreeSet<(String, String)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(folder_name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        // Follow symlinks safely during read-only discovery (CC Switch / npx skills / .agents symlinks).
        if !path.is_dir() {
            continue;
        }
        let is_system = folder_name.starts_with('.');
        let skill_md = path.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        if !seen.insert((tool.to_owned(), folder_name.clone())) {
            continue;
        }
        let is_symlink = entry.file_type().is_ok_and(|ft| ft.is_symlink());
        let (name, description) = parse_skill_frontmatter(&skill_md, &folder_name);
        out.push(SkillEntry {
            tool,
            tool_label,
            dir_name: folder_name,
            name,
            description,
            kind: "skill",
            read_only: is_system || is_symlink,
            path: path.display().to_string(),
        });
    }
}

fn parse_skill_frontmatter(path: &Path, fallback_name: &str) -> (String, Option<String>) {
    let Ok(text) = fs::read_to_string(path) else {
        return (fallback_name.to_owned(), None);
    };
    extract_frontmatter_fields(&text, fallback_name)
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

pub(crate) fn read_skill_content(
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
