"use strict";

const fs = require("fs");
const path = require("path");

/**
 * Minimal SKILL.md frontmatter reader (name / description).
 * Avoids a YAML dependency — enough for hub listing.
 */
function parseFrontmatter(text) {
  if (typeof text !== "string") return {};
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

function readSkillMeta(dir) {
  const directory = path.basename(dir);
  const skillMd = path.join(dir, "SKILL.md");
  let name = directory;
  let description = "";
  if (fs.existsSync(skillMd)) {
    try {
      const fm = parseFrontmatter(fs.readFileSync(skillMd, "utf8"));
      if (fm.name) name = String(fm.name).trim() || name;
      if (fm.description) description = String(fm.description).trim();
    } catch {
      /* keep defaults */
    }
  }
  return { directory, name, description, hasSkillMd: fs.existsSync(skillMd) };
}

/** Write or refresh SKILL.md frontmatter (keeps body when file already exists). */
function writeSkillMd(dir, { name, description, body } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const skillMd = path.join(dir, "SKILL.md");
  let rest = typeof body === "string" ? body : "\n";
  if (fs.existsSync(skillMd) && body == null) {
    try {
      const text = fs.readFileSync(skillMd, "utf8");
      const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
      rest = m ? m[1] : text;
    } catch {
      rest = "\n";
    }
  }
  if (!rest.startsWith("\n") && rest.length) rest = `\n${rest}`;
  if (!rest.endsWith("\n")) rest = `${rest}\n`;
  const safeName = String(name || path.basename(dir)).replace(/[\r\n]+/g, " ").trim() || path.basename(dir);
  const safeDesc = String(description || "").replace(/[\r\n]+/g, " ").trim();
  const content = `---\nname: ${safeName}\ndescription: ${safeDesc}\n---${rest}`;
  fs.writeFileSync(skillMd, content, "utf8");
  return skillMd;
}

function listSkillDirs(root) {
  if (!root || !fs.existsSync(root)) return [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (ent.name.startsWith(".")) continue;
    const full = path.join(root, ent.name);
    // Accept dir or symlink-to-dir
    let isDir = ent.isDirectory();
    if (!isDir) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    out.push(full);
  }
  return out;
}

module.exports = { parseFrontmatter, readSkillMeta, writeSkillMd, listSkillDirs };
