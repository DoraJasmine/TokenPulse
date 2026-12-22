use std::collections::BTreeMap;
use std::fs;
use std::time::Duration;

use axum::Router;
use axum::extract::Json as AxumJson;
use axum::routing::post;
use serde_json::{Value, json};
use tokio::net::TcpListener;

use super::health::{probe_http, probe_stdio};
use super::mcp::{
    McpDeletePayload, McpTogglePayload, McpUpsertPayload, ResolvedLocalSpec, delete_server,
    load_resolved_spec, scan_all as scan_mcp, toggle_server, upsert_server,
};
use super::skills::{
    SkillDeletePayload, SkillDistributePayload, SkillSavePayload, delete_skill, distribute_skill,
    read_skill_content, save_skill, scan_all as scan_skills,
};
use super::{ExtError, ExtensionRoots, atomic_write_verified, backup_file};

fn make_roots() -> anyhow::Result<(tempfile::TempDir, ExtensionRoots)> {
    let dir = tempfile::tempdir()?;
    let home = dir.path().join("home");
    let data = dir.path().join("data");
    fs::create_dir_all(&home)?;
    fs::create_dir_all(&data)?;
    Ok((dir, ExtensionRoots::from_home(home, data)))
}

#[test]
fn json_mcp_roundtrip_preserves_unknown_fields_and_secrets_without_echoing() -> anyhow::Result<()> {
    let (_tmp, roots) = make_roots()?;
    let claude_json = roots.home.join(".claude.json");
    fs::write(
        &claude_json,
        r#"{
  "numStartups": 42,
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_TOKEN": "ghp_super_secret_token_999"
      },
      "customToolMeta": "keep-me"
    }
  }
}"#,
    )?;

    // Scan returns only key names, never secret values
    let listed = scan_mcp(&roots);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].env_keys, vec!["GITHUB_TOKEN".to_owned()]);
    let serialized = serde_json::to_string(&listed)?;
    assert!(!serialized.contains("ghp_super_secret_token_999"));

    // Edit args while preserving GITHUB_TOKEN without resubmitting it
    upsert_server(
        &roots,
        &McpUpsertPayload {
            tool: "claude-code".into(),
            name: "github".into(),
            scope: None,
            project_path: None,
            transport: "stdio".into(),
            target: "npx".into(),
            args: vec!["-y".into(), "@mcp/github@2".into()],
            env: BTreeMap::from([("EXTRA_FLAG".into(), "1".into())]),
            preserve_env_keys: vec!["GITHUB_TOKEN".into()],
            headers: BTreeMap::new(),
            preserve_header_keys: Vec::new(),
            disabled: false,
        },
    )?;

    let raw: Value = serde_json::from_str(&fs::read_to_string(&claude_json)?)?;
    assert_eq!(raw["numStartups"], 42);
    assert_eq!(raw["mcpServers"]["github"]["customToolMeta"], "keep-me");
    assert_eq!(
        raw["mcpServers"]["github"]["env"]["GITHUB_TOKEN"],
        "ghp_super_secret_token_999"
    );
    assert_eq!(raw["mcpServers"]["github"]["env"]["EXTRA_FLAG"], "1");

    // Toggle disabled & delete
    toggle_server(
        &roots,
        &McpTogglePayload {
            tool: "claude-code".into(),
            name: "github".into(),
            scope: None,
            project_path: None,
            disabled: true,
        },
    )?;
    assert!(scan_mcp(&roots)[0].disabled);

    delete_server(
        &roots,
        &McpDeletePayload {
            tool: "claude-code".into(),
            name: "github".into(),
            scope: None,
            project_path: None,
            confirm: true,
        },
    )?;
    assert!(scan_mcp(&roots).is_empty());
    Ok(())
}

#[test]
fn codex_toml_edit_preserves_comments_and_unknown_sections() -> anyhow::Result<()> {
    let (_tmp, roots) = make_roots()?;
    let codex_dir = roots.home.join(".codex");
    fs::create_dir_all(&codex_dir)?;
    let cfg = codex_dir.join("config.toml");
    fs::write(
        &cfg,
        "# top user comment\nmodel = \"gpt-5\"\n\n[profiles.fast]\n# profile note\nreasoning_effort = \"low\"\n",
    )?;

    upsert_server(
        &roots,
        &McpUpsertPayload {
            tool: "codex".into(),
            name: "context7".into(),
            scope: None,
            project_path: None,
            transport: "http".into(),
            target: "https://mcp.context7.com/mcp".into(),
            args: Vec::new(),
            env: BTreeMap::new(),
            preserve_env_keys: Vec::new(),
            headers: BTreeMap::from([("Authorization".into(), "Bearer secret-c7".into())]),
            preserve_header_keys: Vec::new(),
            disabled: false,
        },
    )?;

    let text = fs::read_to_string(&cfg)?;
    assert!(text.contains("# top user comment"));
    assert!(text.contains("# profile note"));
    assert!(text.contains("[profiles.fast]"));
    assert!(text.contains("https://mcp.context7.com/mcp"));

    let listed = scan_mcp(&roots);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].tool, "codex");
    assert_eq!(listed[0].header_keys, vec!["Authorization".to_owned()]);
    assert!(!serde_json::to_string(&listed)?.contains("secret-c7"));
    Ok(())
}

#[test]
fn project_scope_rejects_unauthorized_paths_and_allows_authorized_workspace() -> anyhow::Result<()>
{
    let (tmp, mut roots) = make_roots()?;
    let allowed = tmp.path().join("workspace-ok");
    let forbidden = tmp.path().join("workspace-evil");
    fs::create_dir_all(&allowed)?;
    fs::create_dir_all(&forbidden)?;
    let allowed_canon = allowed.canonicalize()?;
    roots.authorized_projects.insert(allowed_canon.clone());

    let err = upsert_server(
        &roots,
        &McpUpsertPayload {
            tool: "claude-code".into(),
            name: "proj-mcp".into(),
            scope: Some("project".into()),
            project_path: Some(forbidden.display().to_string()),
            transport: "stdio".into(),
            target: "node".into(),
            args: vec!["server.js".into()],
            env: BTreeMap::new(),
            preserve_env_keys: Vec::new(),
            headers: BTreeMap::new(),
            preserve_header_keys: Vec::new(),
            disabled: false,
        },
    )
    .unwrap_err();
    assert_eq!(err, ExtError::UnauthorizedProject);

    upsert_server(
        &roots,
        &McpUpsertPayload {
            tool: "claude-code".into(),
            name: "proj-mcp".into(),
            scope: Some("project".into()),
            project_path: Some(allowed_canon.display().to_string()),
            transport: "stdio".into(),
            target: "node".into(),
            args: vec!["server.js".into()],
            env: BTreeMap::new(),
            preserve_env_keys: Vec::new(),
            headers: BTreeMap::new(),
            preserve_header_keys: Vec::new(),
            disabled: false,
        },
    )?;

    let listed = scan_mcp(&roots);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].scope, "project");
    assert_eq!(listed[0].name, "proj-mcp");
    let resolved = load_resolved_spec(
        &roots,
        "claude-code",
        "proj-mcp",
        Some("project"),
        Some(&allowed_canon.display().to_string()),
    )?;
    assert_eq!(resolved.target, "node");
    Ok(())
}

#[test]
fn atomic_write_rolls_back_from_backup_when_verification_fails() -> anyhow::Result<()> {
    let (_tmp, roots) = make_roots()?;
    let target = roots.home.join("test.json");
    fs::write(&target, r#"{"valid": true}"#)?;
    let backup = backup_file(&roots.data_dir, "claude-code", &target)?;
    assert!(backup.is_some());

    let err = atomic_write_verified(&target, "not valid json", backup.as_deref(), |t| {
        serde_json::from_str::<Value>(t).is_ok()
    })
    .unwrap_err();
    assert_eq!(err, ExtError::ParseFailed);
    assert_eq!(fs::read_to_string(&target)?, r#"{"valid": true}"#);
    Ok(())
}

#[test]
fn skills_crud_preserves_frontmatter_protects_system_and_distributes() -> anyhow::Result<()> {
    let (_tmp, roots) = make_roots()?;
    // Create a read-only .system skill
    let sys_dir = roots.home.join(".codex").join("skills").join(".system");
    fs::create_dir_all(&sys_dir)?;
    fs::write(
        sys_dir.join("SKILL.md"),
        "---\nname: system-core\ndescription: builtin\n---\n\nProtected.\n",
    )?;

    // Reject writes or deletes on .system
    assert_eq!(
        delete_skill(
            &roots,
            &SkillDeletePayload {
                tool: "codex".into(),
                dir_name: ".system".into(),
                confirm: true,
            },
        )
        .unwrap_err(),
        ExtError::InvalidName
    );

    // Create a custom skill with extra frontmatter key
    let custom_dir = roots.home.join(".agents").join("skills").join("my-skill");
    fs::create_dir_all(&custom_dir)?;
    fs::write(
        custom_dir.join("SKILL.md"),
        "---\nname: My Skill\ndescription: v1\ncustom-tag: keep-this\n---\n\nOriginal body.\n",
    )?;

    // Structured edit preserves custom-tag
    save_skill(
        &roots,
        &SkillSavePayload {
            tool: "shared".into(),
            dir_name: "my-skill".into(),
            content: None,
            name: Some("My Skill v2".into()),
            description: Some("updated desc".into()),
            body: Some("New instructions.".into()),
        },
    )?;

    let detail = read_skill_content(&roots, "shared", "my-skill")?;
    assert_eq!(detail.name, "My Skill v2");
    assert_eq!(detail.description.as_deref(), Some("updated desc"));
    assert!(detail.content.contains("custom-tag: keep-this"));
    assert!(detail.content.contains("New instructions."));

    // Distribute to claude-code and codex
    distribute_skill(
        &roots,
        &SkillDistributePayload {
            source_tool: "shared".into(),
            dir_name: "my-skill".into(),
            target_tools: vec!["claude-code".into(), "codex".into()],
            overwrite: false,
        },
    )?;

    // Conflict when overwrite=false on second distribute
    assert_eq!(
        distribute_skill(
            &roots,
            &SkillDistributePayload {
                source_tool: "shared".into(),
                dir_name: "my-skill".into(),
                target_tools: vec!["claude-code".into()],
                overwrite: false,
            },
        )
        .unwrap_err(),
        ExtError::Conflict
    );

    let all = scan_skills(&roots);
    assert!(
        all.iter()
            .any(|s| s.tool == "claude-code" && s.dir_name == "my-skill")
    );
    assert!(
        all.iter()
            .any(|s| s.tool == "codex" && s.dir_name == "my-skill")
    );
    // Built-in .system skills are excluded from user-facing skill listings
    assert!(!all.iter().any(|s| s.dir_name == ".system"));

    // Delete copied skill cleanly
    delete_skill(
        &roots,
        &SkillDeletePayload {
            tool: "claude-code".into(),
            dir_name: "my-skill".into(),
            confirm: true,
        },
    )?;
    assert!(
        !scan_skills(&roots)
            .iter()
            .any(|s| s.tool == "claude-code" && s.dir_name == "my-skill")
    );
    Ok(())
}

#[tokio::test]
async fn mcp_http_health_handshake_counts_tools_and_hides_headers() -> anyhow::Result<()> {
    let app = Router::new().route(
        "/mcp",
        post(|AxumJson(body): AxumJson<Value>| async move {
            let method = body.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "initialize" => AxumJson(json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "serverInfo": { "name": "mock-http-mcp", "version": "1.2.3" },
                        "capabilities": {}
                    }
                })),
                "tools/list" => AxumJson(json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "result": {
                        "tools": [
                            { "name": "ping" },
                            { "name": "search" }
                        ]
                    }
                })),
                _ => AxumJson(json!({ "jsonrpc": "2.0", "result": {} })),
            }
        }),
    );

    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let spec = ResolvedLocalSpec {
        transport: "http".into(),
        target: format!("http://{addr}/mcp"),
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::from([("Authorization".into(), "Bearer hidden-secret-xyz".into())]),
        cwd: None,
    };
    let result = probe_http(&spec, Duration::from_secs(3)).await;
    handle.abort();

    assert!(result.ok);
    assert!(result.verified);
    assert_eq!(result.server_name.as_deref(), Some("mock-http-mcp"));
    assert_eq!(result.server_version.as_deref(), Some("1.2.3"));
    assert_eq!(result.tool_count, Some(2));
    assert!(!serde_json::to_string(&result)?.contains("hidden-secret-xyz"));
    Ok(())
}

#[tokio::test]
async fn mcp_stdio_health_handshake_runs_initialize_and_tools_list() -> anyhow::Result<()> {
    let script = concat!(
        "const rl = require('readline').createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-stdio', version: '0.9.0' } } }) + '\\n');",
        "  } else if (msg.method === 'tools/list') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] } }) + '\\n');",
        "  }",
        "});"
    );
    let spec = ResolvedLocalSpec {
        transport: "stdio".into(),
        target: "node".into(),
        args: vec!["-e".into(), script.into()],
        env: BTreeMap::from([("API_SECRET".into(), "stdio-secret-42".into())]),
        headers: BTreeMap::new(),
        cwd: None,
    };
    let result = probe_stdio(&spec, Duration::from_secs(4)).await;
    assert!(result.ok, "detail: {}", result.detail);
    assert!(result.verified);
    assert_eq!(result.server_name.as_deref(), Some("mock-stdio"));
    assert_eq!(result.tool_count, Some(3));
    assert!(!serde_json::to_string(&result)?.contains("stdio-secret-42"));
    Ok(())
}

#[test]
fn discovers_ccswitch_fallback_mcp_and_skills_with_kind_and_sanitized_paths() -> anyhow::Result<()>
{
    let (_tmp, roots) = make_roots()?;

    // Fallback MCP configs: ~/.kimi/mcp.json + ~/.grok/config.toml
    fs::create_dir_all(roots.home.join(".kimi"))?;
    fs::write(
        roots.home.join(".kimi").join("mcp.json"),
        r#"{ "mcpServers": { "kimi-docs": { "url": "https://docs.kimi.com/mcp" } } }"#,
    )?;
    fs::create_dir_all(roots.home.join(".grok"))?;
    fs::write(
        roots.home.join(".grok").join("config.toml"),
        "[mcp_servers.grok-ctx]\ncommand = \"npx\"\nargs = [\"-y\", \"@ctx/mcp\"]\n",
    )?;

    // CC Switch shared skills + Claude command
    let ccs_skill = roots
        .home
        .join(".cc-switch")
        .join("skills")
        .join("clean-code");
    fs::create_dir_all(&ccs_skill)?;
    fs::write(
        ccs_skill.join("SKILL.md"),
        "---\nname: clean-code\ndescription: Clean code rules\n---\n\n# Body\n",
    )?;
    let cmd_dir = roots.home.join(".claude").join("commands");
    fs::create_dir_all(&cmd_dir)?;
    fs::write(
        cmd_dir.join("review.md"),
        "---\nname: /review\n---\nReview PR",
    )?;

    let mcps = scan_mcp(&roots);
    assert!(
        mcps.iter()
            .any(|m| m.tool == "kimi-code" && m.name == "kimi-docs")
    );
    assert!(
        mcps.iter()
            .any(|m| m.tool == "cursor" && m.name == "grok-ctx")
    );

    let skills = scan_skills(&roots);
    let found_skill = skills
        .iter()
        .find(|s| s.dir_name == "clean-code")
        .expect("cc-switch skill discovered");
    assert_eq!(found_skill.kind, "skill");
    assert_eq!(found_skill.tool, "shared");
    let found_cmd = skills
        .iter()
        .find(|s| s.dir_name == "cmd:review")
        .expect("claude command discovered");
    assert_eq!(found_cmd.kind, "command");

    assert_eq!(
        super::sanitize_home_display_path(&roots.home, &found_skill.path),
        "~/.cc-switch/skills/clean-code"
    );
    Ok(())
}

#[test]
#[allow(clippy::too_many_lines)]
fn filters_builtin_gemini_plugins_parses_multiline_yaml_and_scans_project_and_grouped_skills()
-> anyhow::Result<()> {
    let (tmp, mut roots) = make_roots()?;

    // 1. Gemini plugin states: one built-in, one disabled, one external user plugin
    let gemini_cfg_dir = roots.home.join(".gemini").join("config");
    fs::create_dir_all(&gemini_cfg_dir)?;
    fs::write(
        gemini_cfg_dir.join("config.json"),
        r#"{
  "plugins": {
    "builtin-sci": { "enabled": true },
    "disabled-ext": { "enabled": false, "installedFrom": "https://example.com/disabled" },
    "user-pack": { "enabled": true, "installedFrom": "https://github.com/acme/user-pack" }
  }
}"#,
    )?;

    let write_plugin_skill = |plugin: &str, skill: &str, md: &str| -> anyhow::Result<()> {
        let dir = gemini_cfg_dir
            .join("plugins")
            .join(plugin)
            .join("skills")
            .join(skill);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join("SKILL.md"), md)?;
        Ok(())
    };

    write_plugin_skill(
        "builtin-sci",
        "pubmed",
        "---\nname: pubmed\ndescription: >-\n  Should be hidden\n---\n",
    )?;
    write_plugin_skill(
        "disabled-ext",
        "hidden-tool",
        "---\nname: hidden-tool\ndescription: Disabled\n---\n",
    )?;
    write_plugin_skill(
        "user-pack",
        "alpha",
        "---\nname: alpha\ndescription: >-\n  Multiline description\n  joined cleanly.\n---\n\nBody\n",
    )?;

    // 2. Nested skill pack under shared .agents/skills/rust-pack/{a,b}
    let pack = roots.home.join(".agents").join("skills").join("rust-pack");
    fs::create_dir_all(pack.join("ownership"))?;
    fs::write(
        pack.join("ownership").join("SKILL.md"),
        "---\nname: ownership\ndescription: |\n  Line one\n  Line two\n---\n",
    )?;

    // 3. Project-level skill under authorized project
    let proj = tmp.path().join("demo-proj");
    let proj_skill = proj.join(".agents").join("skills").join("proj-helper");
    fs::create_dir_all(&proj_skill)?;
    fs::write(
        proj_skill.join("SKILL.md"),
        "---\nname: proj-helper\ndescription: Project scoped skill\n---\n",
    )?;
    let proj_canon = proj.canonicalize()?;
    roots.authorized_projects.insert(proj_canon.clone());

    let skills = scan_skills(&roots);

    // Built-in and disabled Gemini plugins must be filtered out
    assert!(!skills.iter().any(|s| s.name == "pubmed"));
    assert!(!skills.iter().any(|s| s.name == "hidden-tool"));

    // User plugin skill is present, grouped by plugin name, with multiline description resolved
    let alpha = skills
        .iter()
        .find(|s| s.name == "alpha")
        .expect("external gemini plugin skill discovered");
    assert_eq!(alpha.kind, "plugin");
    assert_eq!(alpha.group_name.as_deref(), Some("user-pack"));
    assert_eq!(
        alpha.description.as_deref(),
        Some("Multiline description joined cleanly.")
    );

    // Nested pack skill is grouped under rust-pack
    let nested = skills
        .iter()
        .find(|s| s.name == "ownership")
        .expect("nested skill pack entry discovered");
    assert_eq!(nested.group_name.as_deref(), Some("rust-pack"));
    assert_eq!(nested.description.as_deref(), Some("Line one\nLine two"));

    // Project-level skill is discovered with project scope and clean path (no Windows verbatim prefix)
    let proj_entry = skills
        .iter()
        .find(|s| s.name == "proj-helper")
        .expect("project skill discovered");
    assert_eq!(proj_entry.scope, "project");
    let proj_display = proj_entry.project_path.as_deref().unwrap_or("");
    assert_ne!(proj_display, "");
    assert!(!proj_display.starts_with(r"\\?\"));

    // Verbatim path normalization
    assert_eq!(
        super::strip_windows_verbatim(r"\\?\D:\DoraMonitor"),
        r"D:\DoraMonitor"
    );
    assert_eq!(
        super::strip_windows_verbatim(r"\\?\UNC\server\share\proj"),
        r"\\server\share\proj"
    );

    // Home directory itself must never be scanned as a project
    let home_canon = roots.home.canonicalize()?;
    roots.authorized_projects.insert(home_canon);
    let skills_with_home = scan_skills(&roots);
    assert!(
        !skills_with_home
            .iter()
            .any(|s| s.scope == "project" && s.dir_name == "rust-pack/ownership")
    );

    // WSL peer deduplication helper
    let distros = vec!["Ubuntu-22.04".to_owned()];
    assert_eq!(
        crate::remote_node::detect_wsl_distro_for_peer("wsl", "http://127.0.0.1:3849", &distros)
            .as_deref(),
        Some("Ubuntu-22.04")
    );
    assert_eq!(
        crate::remote_node::detect_wsl_distro_for_peer(
            "linux-server",
            "http://192.168.1.50:3847",
            &distros
        ),
        None
    );

    Ok(())
}

#[test]
fn filters_codex_builtin_plugin_and_grok_builtin_skills_while_preserving_user_skills()
-> anyhow::Result<()> {
    let (_tmp, roots) = make_roots()?;

    // Plugin-bundled diagnostic skills copied into ~/.codex/skills with disable-model-invocation: true
    for (dir, md) in [
        (
            "ctx-doctor",
            "---\nname: ctx-doctor\ndescription: Check that context-mode is installed.\ndisable-model-invocation: true\n---\n",
        ),
        (
            "ctx-stats",
            "---\nname: ctx-stats\ndescription: Show context stats.\ndisable-model-invocation: true\n---\n",
        ),
        (
            "skill-creator",
            "---\nname: skill-creator\ndescription: Create or update a Codex skill\n---\n",
        ),
        (
            "my-user-skill",
            "---\nname: my-user-skill\ndescription: Real custom workflow skill\n---\n",
        ),
    ] {
        let p = roots.home.join(".codex").join("skills").join(dir);
        fs::create_dir_all(&p)?;
        fs::write(p.join("SKILL.md"), md)?;
    }

    // Grok built-in skill creator under ~/.grok/skills
    let grok_builtin = roots.home.join(".grok").join("skills").join("make-skill");
    fs::create_dir_all(&grok_builtin)?;
    fs::write(
        grok_builtin.join("SKILL.md"),
        "---\nname: make-skill\ndescription: Interactively create a new Grok skill (SKILL.md + optional scripts)\n---\n",
    )?;

    // User-managed skill under ~/.agents/skills (always kept even if disable-model-invocation is set)
    let shared_skill = roots.home.join(".agents").join("skills").join("humanizer");
    fs::create_dir_all(&shared_skill)?;
    fs::write(
        shared_skill.join("SKILL.md"),
        "---\nname: humanizer\ndescription: Remove AI writing patterns\n---\n",
    )?;

    let skills = scan_skills(&roots);
    assert!(!skills.iter().any(|s| s.dir_name == "ctx-doctor"));
    assert!(!skills.iter().any(|s| s.dir_name == "ctx-stats"));
    assert!(!skills.iter().any(|s| s.dir_name == "skill-creator"));
    assert!(!skills.iter().any(|s| s.dir_name == "make-skill"));
    assert!(skills.iter().any(|s| s.dir_name == "my-user-skill"));
    assert!(skills.iter().any(|s| s.dir_name == "humanizer"));
    Ok(())
}

#[test]
fn extensions_cache_skips_unchanged_scan_and_invalidates_on_write() -> anyhow::Result<()> {
    let (_tmp, roots) = make_roots()?;
    let mut scan_calls = 0usize;

    let first =
        super::cache::refresh_local_incremental(&roots.data_dir, &roots, false, false, |r| {
            scan_calls += 1;
            super::scan_with_roots(r)
        });
    assert!(first.is_some());
    assert_eq!(scan_calls, 1);

    // Unchanged directory fingerprint must skip calling scan_fn
    let second =
        super::cache::refresh_local_incremental(&roots.data_dir, &roots, false, false, |r| {
            scan_calls += 1;
            super::scan_with_roots(r)
        });
    assert!(second.is_some());
    assert_eq!(scan_calls, 1);

    // Disk file exists and can be read immediately via read_local_cached
    assert!(roots.data_dir.join("extensions-cache.json").exists());
    let (cached_val, stale) =
        super::cache::read_local_cached(&roots.data_dir, false).expect("cached entry");
    assert!(cached_val.is_object());
    assert!(!stale);

    // Invalidating clears local entry so next refresh re-scans
    super::cache::invalidate_local(&roots.data_dir);
    assert!(super::cache::read_local_cached(&roots.data_dir, false).is_none());
    let third =
        super::cache::refresh_local_incremental(&roots.data_dir, &roots, false, false, |r| {
            scan_calls += 1;
            super::scan_with_roots(r)
        });
    assert!(third.is_some());
    assert_eq!(scan_calls, 2);
    Ok(())
}

#[test]
fn read_skill_content_supports_discovered_project_and_fallback_skills_and_rejects_arbitrary_paths()
-> anyhow::Result<()> {
    let (tmp, mut roots) = make_roots()?;

    let proj = tmp.path().join("workspace-demo");
    let proj_skill = proj.join(".agents").join("skills").join("proj-reader");
    fs::create_dir_all(&proj_skill)?;
    fs::write(
        proj_skill.join("SKILL.md"),
        "---\nname: proj-reader\ndescription: Project skill body\n---\n\n# Project Instructions\n",
    )?;
    roots.authorized_projects.insert(proj.canonicalize()?);

    let fallback_skill = roots
        .home
        .join(".cc-switch")
        .join("skills")
        .join("ccs-helper");
    fs::create_dir_all(&fallback_skill)?;
    fs::write(
        fallback_skill.join("SKILL.md"),
        "---\nname: ccs-helper\ndescription: Fallback skill\n---\n\n# Fallback Body\n",
    )?;

    let secret_file = tmp.path().join("secret.md");
    fs::write(&secret_file, "TOP SECRET")?;

    let discovered = scan_skills(&roots);
    let proj_entry = discovered
        .iter()
        .find(|s| s.dir_name == "proj-reader")
        .expect("project skill discovered");
    let detail = super::skills::read_skill_content_with_path(
        &roots,
        proj_entry.tool,
        &proj_entry.dir_name,
        Some(&proj_entry.path),
    )?;
    assert!(detail.content.contains("# Project Instructions"));

    let fallback_detail =
        super::skills::read_skill_content_with_path(&roots, "shared", "ccs-helper", None)?;
    assert!(fallback_detail.content.contains("# Fallback Body"));

    // Arbitrary path outside discovered skills must be rejected.
    let rejected = super::skills::read_skill_content_with_path(
        &roots,
        "shared",
        "proj-reader",
        Some(&secret_file.display().to_string()),
    );
    assert!(rejected.is_err());
    Ok(())
}

#[test]
fn read_skill_content_rejects_symlink_dir_escape_with_or_without_path() -> anyhow::Result<()> {
    let (tmp, roots) = make_roots()?;
    let outside_dir = tmp.path().join("outside-secret-skill");
    fs::create_dir_all(&outside_dir)?;
    fs::write(
        outside_dir.join("SKILL.md"),
        "---\nname: leak\ndescription: secret\n---\n\nDO NOT READ\n",
    )?;
    let skills_root = roots.home.join(".claude").join("skills");
    fs::create_dir_all(&skills_root)?;
    let link_dir = skills_root.join("evil-link");

    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_dir, &link_dir)?;
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(&outside_dir, &link_dir).is_err() {
        // Without Developer Mode / SeCreateSymbolicLinkPrivilege on Windows, skip symlink creation.
        return Ok(());
    }

    let err_no_path =
        super::skills::read_skill_content_with_path(&roots, "claude-code", "evil-link", None)
            .unwrap_err();
    assert!(matches!(
        err_no_path,
        ExtError::SymlinkRejected | ExtError::PathEscape
    ));

    let err_with_path = super::skills::read_skill_content_with_path(
        &roots,
        "claude-code",
        "evil-link",
        Some(&link_dir.display().to_string()),
    )
    .unwrap_err();
    assert!(matches!(
        err_with_path,
        ExtError::SymlinkRejected | ExtError::PathEscape
    ));
    Ok(())
}
