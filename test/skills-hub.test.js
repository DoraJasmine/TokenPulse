"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createSkillsHub } = require("../src/skills-hub");
const { parseFrontmatter } = require("../src/skills/parse");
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
