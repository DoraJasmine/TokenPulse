"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createSkillsHub } = require("../src/skills-hub");
const { parseFrontmatter, readSkillMeta } = require("../src/skills/parse");
const { syncSkillToApp, isSymlink } = require("../src/skills/sync");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "doramonitor-skills-"));
}

function writeSkill(dir, name, description) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`
  );
}

test("parseFrontmatter reads name and description", () => {
  const fm = parseFrontmatter("---\nname: demo\ndescription: hello world\n---\n\nx");
  assert.equal(fm.name, "demo");
  assert.equal(fm.description, "hello world");
});

test("syncSkillToApp copies by default", () => {
  const root = tmp();
  const src = path.join(root, "ssot", "demo-skill");
  const dest = path.join(root, "claude", "skills", "demo-skill");
  writeSkill(src, "Demo", "desc");
  const out = syncSkillToApp(src, dest, "copy");
  assert.equal(out.method, "copy");
  assert.equal(fs.existsSync(path.join(dest, "SKILL.md")), true);
  assert.equal(isSymlink(dest), false);
});

test("hub imports unmanaged skill into SSOT and enables the source app", () => {
  const root = tmp();
  const claudeSkills = path.join(root, ".claude", "skills");
  const unmanaged = path.join(claudeSkills, "from-claude");
  writeSkill(unmanaged, "From Claude", "imported skill");

  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    claudeSkillsDir: claudeSkills,
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: path.join(root, "no-cursor"),
    geminiSkillsDir: path.join(root, "no-gemini", "skills"),
    codexHome: path.join(root, "no-codex"),
    agentsSkillsDir: path.join(root, "no-agents", "skills"),
  });

  const before = hub.list();
  assert.equal(before.unmanaged.length, 1);
  assert.equal(before.unmanaged[0].directory, "from-claude");

  const imported = hub.importUnmanaged();
  assert.equal(imported.imported, 1);
  assert.ok(fs.existsSync(path.join(root, "ssot-skills", "from-claude", "SKILL.md")));
  const skill = imported.skills.find((s) => s.directory === "from-claude");
  assert.equal(skill.apps["claude-code"], true);
  assert.equal(skill.name, "From Claude");
  assert.equal(hub.list().unmanaged.length, 0);
});

test("hub upsert toggles app enable and removes on disable", () => {
  const root = tmp();
  const claudeSkills = path.join(root, ".claude", "skills");
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });

  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    claudeSkillsDir: claudeSkills,
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: path.join(root, "no-cursor"),
    geminiSkillsDir: path.join(root, "no-gemini", "skills"),
    codexHome: path.join(root, "no-codex"),
    agentsSkillsDir: path.join(root, "no-agents"),
  });

  const staged = path.join(root, "stage", "toggle-me");
  writeSkill(staged, "Toggle", "x");
  hub.stageSkillFromDir(staged, "toggle-me");

  const enabled = hub.upsert({
    id: "toggle-me",
    directory: "toggle-me",
    apps: { "claude-code": true },
  });
  assert.ok(enabled.applyResults.some((r) => r.app === "claude-code" && r.ok));
  assert.equal(fs.existsSync(path.join(claudeSkills, "toggle-me", "SKILL.md")), true);

  hub.upsert({
    id: "toggle-me",
    directory: "toggle-me",
    apps: { "claude-code": false },
  });
  assert.equal(fs.existsSync(path.join(claudeSkills, "toggle-me")), false);
});

test("hub upsert createIfMissing writes stub SKILL.md and setSyncMethod persists", () => {
  const root = tmp();
  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    claudeSkillsDir: path.join(root, "no-claude", "skills"),
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: path.join(root, "no-cursor"),
    geminiSkillsDir: path.join(root, "no-gemini", "skills"),
    codexHome: path.join(root, "no-codex"),
    agentsSkillsDir: path.join(root, "no-agents"),
  });

  const created = hub.upsert(
    {
      id: "brand-new",
      directory: "brand-new",
      name: "Brand New",
      description: "created in hub",
      apps: {},
    },
    { apply: false, createIfMissing: true }
  );
  assert.ok(fs.existsSync(path.join(root, "ssot-skills", "brand-new", "SKILL.md")));
  assert.equal(created.skill.name, "Brand New");

  const next = hub.setSyncMethod("symlink");
  assert.equal(next.syncMethod, "symlink");
  assert.equal(hub.list().syncMethod, "symlink");
});

test("readSkillMeta and sanitizeForSync preserve repo source metadata", () => {
  const root = tmp();
  const claudeSkills = path.join(root, ".claude", "skills");
  const skillDir = path.join(claudeSkills, "find-skills");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: find-skills\ndescription: discover skills\nrepo: vercel-labs/skills\n---\n\nBody.\n"
  );
  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    claudeSkillsDir: claudeSkills,
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: path.join(root, "no-cursor"),
    geminiSkillsDir: path.join(root, "no-gemini", "skills"),
    codexHome: path.join(root, "no-codex"),
    agentsSkillsDir: path.join(root, "no-agents"),
  });
  const imported = hub.importUnmanaged();
  assert.equal(imported.skills[0].source, "vercel-labs/skills");
  assert.equal(imported.skills[0].repoOwner, "vercel-labs");
  assert.equal(imported.skills[0].repoName, "skills");
  const manifest = hub.sanitizeForSync();
  assert.equal(manifest.skills[0].source, "vercel-labs/skills");
});

test("parseFrontmatter supports multi-line YAML scalars, BOM, metadata maps, and markdown fallback", () => {
  const { parseFrontmatter, readSkillMeta } = require("../src/skills/parse");
  const raw =
    "\uFEFF---\n" +
    "name: modern-web-guidance\n" +
    "description: |\n" +
    "  First line of guidance.\n" +
    "  Second line of guidance.\n" +
    "metadata:\n" +
    "  author: google\n" +
    "  repository: org/web-kit\n" +
    "  version: 2.1.0\n" +
    "---\n\n# Body\n";
  const fm = parseFrontmatter(raw);
  assert.equal(fm.name, "modern-web-guidance");
  assert.equal(fm.description, "First line of guidance.\nSecond line of guidance.");
  assert.equal(fm.metadata.author, "google");

  const root = tmp();
  const sdir = path.join(root, "plain-md");
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "skill.md"), "# Plain Tool Skill\n\nHelps analyze logs quickly.\n");
  const meta = readSkillMeta(sdir);
  assert.equal(meta.name, "Plain Tool Skill");
  assert.equal(meta.description, "Helps analyze logs quickly.");
  assert.equal(meta.hasSkillMd, true);
});

test("discovers nested sub-skills, excludes built-in/.system packs, and supports installToProject", () => {
  const root = tmp();
  const agentsDir = path.join(root, ".agents", "skills");
  const codexHome = path.join(root, ".codex");
  const projectDir = path.join(root, "repo-alpha");

  // Parent skill with nested sub-skills + script resource dir (scripts must be skipped)
  fs.mkdirSync(path.join(agentsDir, "kubai-icons", "styles", "duotone"), { recursive: true });
  fs.mkdirSync(path.join(agentsDir, "kubai-icons", "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "kubai-icons", "SKILL.md"),
    "---\nname: Kubai Icons\ndescription: Main icon pack\n---\n"
  );
  fs.writeFileSync(
    path.join(agentsDir, "kubai-icons", "styles", "duotone", "SKILL.md"),
    "---\nname: Duotone Icons\ndescription: Duotone sub-style\n---\n"
  );
  fs.writeFileSync(
    path.join(agentsDir, "kubai-icons", "scripts", "SKILL.md"),
    "---\nname: should-ignore\n---\n"
  );

  // Hidden .system pack skill (built-in Codex system skill must NOT appear)
  fs.mkdirSync(path.join(codexHome, "skills", ".system", "skill-creator"), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "skills", ".system", ".codex-system-skills.marker"),
    "marker\n"
  );
  fs.writeFileSync(
    path.join(codexHome, "skills", ".system", "skill-creator", "SKILL.md"),
    "---\nname: Skill Creator\ndescription: Codex system helper\n---\n"
  );
  // Built-in Cursor & Antigravity skills must NOT appear
  fs.mkdirSync(path.join(root, ".cursor", "skills-cursor", "builtin-helper"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".cursor", "skills-cursor", "builtin-helper", "SKILL.md"),
    "---\nname: Builtin Helper\ndescription: Builtin\n---\n"
  );
  fs.mkdirSync(path.join(root, ".gemini", "antigravity", "builtin", "skills", "agy-guide"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(root, ".gemini", "antigravity", "builtin", "skills", "agy-guide", "SKILL.md"),
    "---\nname: AGY Guide\ndescription: Builtin\n---\n"
  );

  // Project-level skill & command
  fs.mkdirSync(path.join(projectDir, ".agents", "skills", "repo-lint"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, ".claude", "commands"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".agents", "skills", "repo-lint", "SKILL.md"),
    "---\nname: Repo Lint\ndescription: Project specific lint rules\n---\n"
  );
  fs.writeFileSync(
    path.join(projectDir, ".claude", "commands", "deploy-check.md"),
    "# Deploy Check\n\nVerify checklist before ship.\n"
  );

  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    includeProjects: true,
    useStore: false,
    projectRoots: [projectDir],
    claudeSkillsDir: path.join(root, ".claude", "skills"),
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, ".gemini", "antigravity"),
    cursorHome: path.join(root, ".cursor"),
    geminiSkillsDir: path.join(root, ".gemini", "skills"),
    codexHome,
    agentsSkillsDir: agentsDir,
  });

  const imported = hub.importUnmanaged();
  assert.ok(imported.skills.find((s) => s.directory === "kubai-icons"));
  assert.equal(imported.skills.some((s) => s.directory === "skill-creator"), false);

  const listed = hub.list();
  assert.ok(
    listed.scopedSkills.find(
      (s) => s.kind === "nested" && s.parentDirectory === "kubai-icons" && s.name === "Duotone Icons"
    )
  );
  assert.equal(
    listed.scopedSkills.some((s) => s.name === "should-ignore"),
    false
  );
  assert.equal(
    listed.scopedSkills.some(
      (s) => s.scope === "builtin" || s.directory === "builtin-helper" || s.directory === "agy-guide"
    ),
    false
  );
  assert.ok(
    listed.scopedSkills.find(
      (s) => s.scope === "project" && s.projectName === "repo-alpha" && s.directory === "repo-lint"
    )
  );
  assert.ok(
    listed.scopedSkills.find(
      (s) => s.scope === "project" && s.kind === "command" && s.directory === "deploy-check"
    )
  );

  // Install a global skill into the project
  const installed = hub.installToProject({
    directory: "kubai-icons",
    projectPath: projectDir,
    appId: "agents",
  });
  assert.equal(installed.ok, true);
  assert.ok(fs.existsSync(path.join(projectDir, ".agents", "skills", "kubai-icons", "SKILL.md")));
});

test("skills-hub: project-scoped upsert and remove preserve project scope without mutating global SSOT", () => {
  const root = tmp();
  const projectDir = path.join(root, "proj-skills");
  fs.mkdirSync(path.join(projectDir, ".dsh", "skills", "repo-lint"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".dsh", "skills", "repo-lint", "SKILL.md"),
    "---\nname: repo-lint\ndescription: Initial project linter\n---\nBody text.\n"
  );

  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    includeProjects: true,
    useStore: false,
    projectRoots: [projectDir],
    claudeSkillsDir: path.join(root, "no-claude", "skills"),
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: path.join(root, "no-cursor"),
    geminiSkillsDir: path.join(root, "no-gemini", "skills"),
    codexHome: path.join(root, "no-codex"),
    agentsSkillsDir: path.join(root, "no-agents", "skills"),
  });

  const before = hub.list();
  const projSkill = before.scopedSkills.find(
    (s) => s.scope === "project" && s.projectPath === projectDir && s.directory === "repo-lint"
  );
  assert.ok(projSkill);
  assert.equal(projSkill.readOnly, false);
  assert.equal(projSkill.apps.dsh, true);
  assert.equal(projSkill.apps.cursor, false);

  // Edit metadata in-place and toggle apps inside projectDir only
  hub.upsert({
    id: projSkill.id,
    directory: "repo-lint",
    scope: "project",
    projectPath: projectDir,
    name: "repo-lint-v2",
    description: "Updated project linter",
    apps: { dsh: true, cursor: true },
  });

  assert.equal(hub.list().skills.some((s) => s.directory === "repo-lint"), false);
  const dshCopy = fs.readFileSync(
    path.join(projectDir, ".dsh", "skills", "repo-lint", "SKILL.md"),
    "utf8"
  );
  assert.match(dshCopy, /Updated project linter/);
  const cursorCopy = fs.readFileSync(
    path.join(projectDir, ".cursor", "skills", "repo-lint", "SKILL.md"),
    "utf8"
  );
  assert.match(cursorCopy, /Updated project linter/);

  // Toggle all apps off: project keeps canonical .agents/skills entry so it isn't lost
  hub.upsert({
    id: projSkill.id,
    directory: "repo-lint",
    scope: "project",
    projectPath: projectDir,
    name: "repo-lint-v2",
    description: "Updated project linter",
    apps: { dsh: false, cursor: false },
  });
  assert.equal(fs.existsSync(path.join(projectDir, ".cursor", "skills", "repo-lint")), false);
  assert.ok(fs.existsSync(path.join(projectDir, ".agents", "skills", "repo-lint", "SKILL.md")));

  // Remove deletes project copies cleanly
  hub.remove(projSkill.id, { scope: "project", projectPath: projectDir, directory: "repo-lint" });
  assert.equal(
    hub.list().scopedSkills.some((s) => s.scope === "project" && s.projectPath === projectDir && s.directory === "repo-lint"),
    false
  );
});

test("readSkillMeta extracts bilingual descriptions from frontmatter and sibling files", () => {
  const root = tmp();

  // 1. Frontmatter description_zh / description_en
  const d1 = path.join(root, "fm-bilingual");
  fs.mkdirSync(d1, { recursive: true });
  fs.writeFileSync(
    path.join(d1, "SKILL.md"),
    "---\nname: fm-bilingual\ndescription: English summary\ndescription_zh: 中文简介\ndescription_en: English summary override\n---\n\nBody.\n"
  );
  const m1 = readSkillMeta(d1);
  assert.equal(m1.description, "English summary");
  assert.equal(m1.descriptionZh, "中文简介");
  assert.equal(m1.descriptionEn, "English summary override");

  // 2. Nested description map { zh, en }
  const d2 = path.join(root, "map-bilingual");
  fs.mkdirSync(d2, { recursive: true });
  fs.writeFileSync(
    path.join(d2, "SKILL.md"),
    "---\nname: map-bilingual\ndescription:\n  zh: 映射中文\n  en: Map English\n---\n\nBody.\n"
  );
  const m2 = readSkillMeta(d2);
  assert.equal(m2.description, "Map English");
  assert.equal(m2.descriptionZh, "映射中文");
  assert.equal(m2.descriptionEn, "Map English");

  // 3. Sibling SKILL.zh.md / README.zh-CN.md fallback when SKILL.md is English-only
  const d3 = path.join(root, "sibling-zh");
  fs.mkdirSync(d3, { recursive: true });
  fs.writeFileSync(
    path.join(d3, "SKILL.md"),
    "---\nname: sibling-zh\ndescription: Primary English description\n---\n\nBody.\n"
  );
  fs.writeFileSync(
    path.join(d3, "README.zh-CN.md"),
    "# 中文标题\n\n这是配套中文说明的第一段。\n"
  );
  const m3 = readSkillMeta(d3);
  assert.equal(m3.description, "Primary English description");
  assert.equal(m3.descriptionZh, "这是配套中文说明的第一段。");
  assert.equal(m3.descriptionEn, null);
});

test("skills-hub discovers ~/.grok/{skills,commands}, ~/.cursor/commands, and project .grok skills under Grok Build", () => {
  const root = tmp();
  const grokDir = path.join(root, ".grok");
  const cursorDir = path.join(root, ".cursor");
  const projectDir = path.join(root, "proj");
  writeSkill(path.join(grokDir, "skills", "grok-global-skill"), "Grok Global", "Global skill in .grok");
  fs.mkdirSync(path.join(grokDir, "commands"), { recursive: true });
  fs.writeFileSync(
    path.join(grokDir, "commands", "audit.md"),
    "---\nname: audit\ndescription: Grok slash command\n---\n\nRun audit.\n"
  );
  fs.mkdirSync(path.join(cursorDir, "commands"), { recursive: true });
  fs.writeFileSync(
    path.join(cursorDir, "commands", "review.md"),
    "---\nname: review\ndescription: Cursor slash command\n---\n\nRun review.\n"
  );
  writeSkill(path.join(projectDir, ".grok", "skills", "repo-grok-skill"), "Repo Grok", "Project .grok skill");

  const hub = createSkillsHub({
    hubPath: path.join(root, "skills-hub.json"),
    ssotDir: path.join(root, "ssot-skills"),
    syncMethod: "copy",
    claudeSkillsDir: path.join(root, "no-claude", "skills"),
    kimiHome: path.join(root, "no-kimi"),
    dshHome: path.join(root, "no-dsh"),
    ompAgentDir: path.join(root, "no-omp"),
    zcodeHome: path.join(root, "no-zcode"),
    antigravityHome: path.join(root, "no-agy"),
    cursorHome: cursorDir,
    grokHome: grokDir,
    geminiSkillsDir: path.join(root, "no-gemini", "skills"),
    codexHome: path.join(root, "no-codex"),
    agentsSkillsDir: path.join(root, "no-agents", "skills"),
    includeProjects: true,
    includeExtraGlobal: true,
    useStore: false,
    projectRoots: [projectDir],
  });

  const list = hub.list();
  const cursorApp = list.apps.find((a) => a.id === "cursor");
  assert.equal(cursorApp.label, "Grok Build");
  assert.equal(cursorApp.present, true);

  assert.ok(list.scopedSkills.some((s) => s.appId === "cursor" && s.directory === "grok-global-skill"));
  assert.ok(list.scopedSkills.some((s) => s.appId === "cursor" && s.kind === "command" && s.name === "audit"));
  assert.ok(list.scopedSkills.some((s) => s.appId === "cursor" && s.kind === "command" && s.name === "review"));
  assert.ok(
    list.scopedSkills.some(
      (s) => s.scope === "project" && s.projectPath === projectDir && s.directory === "repo-grok-skill" && s.apps.cursor
    )
  );
});
