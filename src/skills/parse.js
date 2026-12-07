"use strict";

const fs = require("fs");
const path = require("path");

const RESOURCE_DIRS = new Set([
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
]);
const ALLOWED_HIDDEN_DIRS = new Set([]);

function unquoteScalar(val) {
  const s = String(val || "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function parseInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((item) => unquoteScalar(item))
    .filter(Boolean);
}

/**
 * Structured YAML frontmatter parser without external dependencies.
 * Supports BOM, literal/folded block scalars (| / >), nested maps (metadata:),
 * inline arrays, and YAML lists.
 */
function parseFrontmatter(text) {
  if (typeof text !== "string") return {};
  const clean = text.replace(/^\uFEFF/, "");
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return {};

  const lines = m[1].split(/\r?\n/);
  const out = {};
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) {
      i += 1;
      continue;
    }

    const topMatch = rawLine.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!topMatch) {
      i += 1;
      continue;
    }

    const key = topMatch[1].trim();
    const rest = topMatch[2].trim();

    // Multi-line YAML block scalar: |, |-, |+, >, >-, >+
    if (/^[|>][+-]?$/.test(rest)) {
      const literal = rest.startsWith("|");
      const blockLines = [];
      let baseIndent = null;
      i += 1;
      while (i < lines.length) {
        const sub = lines[i];
        if (!sub.trim()) {
          blockLines.push("");
          i += 1;
          continue;
        }
        const indentMatch = sub.match(/^(\s+)(.*)$/);
        if (!indentMatch) break;
        const indentLen = indentMatch[1].length;
        if (baseIndent == null) baseIndent = indentLen;
        if (indentLen < baseIndent) break;
        blockLines.push(sub.slice(baseIndent));
        i += 1;
      }
      while (blockLines.length && !blockLines[blockLines.length - 1].trim()) {
        blockLines.pop();
      }
      if (literal) {
        out[key] = blockLines.join("\n").trim();
      } else {
        // Folded scalar: join consecutive non-empty lines with spaces, preserve blank lines.
        const paragraphs = [];
        let cur = [];
        for (const bl of blockLines) {
          if (!bl.trim()) {
            if (cur.length) {
              paragraphs.push(cur.join(" "));
              cur = [];
            }
          } else {
            cur.push(bl.trim());
          }
        }
        if (cur.length) paragraphs.push(cur.join(" "));
        out[key] = paragraphs.join("\n\n").trim();
      }
      continue;
    }

    // Nested map or YAML list under `key:`
    if (rest === "") {
      const nestedObj = {};
      const list = [];
      let sawMap = false;
      let sawList = false;
      i += 1;
      while (i < lines.length) {
        const sub = lines[i];
        if (!sub.trim() || sub.trim().startsWith("#")) {
          i += 1;
          continue;
        }
        const indentMatch = sub.match(/^(\s+)(.*)$/);
        if (!indentMatch) break;
        const body = indentMatch[2].trim();
        if (body.startsWith("- ")) {
          sawList = true;
          list.push(unquoteScalar(body.slice(2)));
        } else {
          const subKv = body.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
          if (subKv) {
            sawMap = true;
            nestedObj[subKv[1].trim()] = unquoteScalar(subKv[2]);
          }
        }
        i += 1;
      }
      if (sawList && !sawMap) out[key] = list;
      else if (sawMap) out[key] = nestedObj;
      else out[key] = "";
      continue;
    }

    if (rest.startsWith("[") && rest.endsWith("]")) {
      out[key] = parseInlineArray(rest);
      i += 1;
      continue;
    }

    // Multi-line continuation of a plain scalar value (indented subsequent lines)
    if (!rest.startsWith('"') && !rest.startsWith("'")) {
      const parts = [rest];
      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j];
        if (!sub.trim()) break;
        if (!/^\s+\S/.test(sub)) break;
        if (/^\s+[A-Za-z0-9_.-]+\s*:/.test(sub) || /^\s*-\s/.test(sub)) break;
        parts.push(sub.trim());
        j += 1;
      }
      out[key] = unquoteScalar(parts.join(" "));
      i = j;
      continue;
    }

    out[key] = unquoteScalar(rest);
    i += 1;
  }

  return out;
}

function extractFallbackMarkdownMeta(text) {
  if (typeof text !== "string") return { name: "", description: "" };
  const clean = text.replace(/^\uFEFF/, "");
  const body = clean.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  let heading = "";
  const paraLines = [];
  let inFence = false;

  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!heading && /^#\s+(.+)$/.test(trimmed)) {
      heading = trimmed.replace(/^#\s+/, "").trim();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (paraLines.length) break;
      continue;
    }
    if (!trimmed) {
      if (paraLines.length) break;
      continue;
    }
    if (/^[>-]\s+/.test(trimmed) && !paraLines.length) continue;
    paraLines.push(trimmed);
  }

  return {
    name: heading,
    description: paraLines.join(" ").trim(),
  };
}

function findSkillMd(dir) {
  for (const name of ["SKILL.md", "skill.md"]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function sanitizeNestedId(raw) {
  return String(raw || "")
    .trim()
    .replace(/[\\/]+/g, "--")
    .replace(/[^A-Za-z0-9._@+-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);
}

const ZH_SKILL_FILES = [
  "SKILL.zh.md",
  "SKILL.zh-CN.md",
  "SKILL.zh_CN.md",
  "skill.zh.md",
  "README.zh.md",
  "README.zh-CN.md",
  "README.zh_CN.md",
];

const EN_SKILL_FILES = [
  "SKILL.en.md",
  "SKILL.en-US.md",
  "skill.en.md",
  "README.en.md",
];

function pickString(val) {
  return typeof val === "string" ? val.trim() : "";
}

function extractLocaleDescFromMap(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const zh = pickString(obj.zh || obj["zh-CN"] || obj["zh-cn"] || obj.zh_cn || obj.zh_CN);
  const en = pickString(obj.en || obj["en-US"] || obj["en-us"] || obj.en_us || obj.en_US);
  const def = pickString(obj.default) || en || zh;
  return { description: def, descriptionZh: zh, descriptionEn: en };
}

function readSiblingMarkdownDesc(dir, filenames) {
  if (!dir) return "";
  for (const fname of filenames) {
    const p = path.join(dir, fname);
    if (!fs.existsSync(p)) continue;
    try {
      const text = fs.readFileSync(p, "utf8");
      const fm = parseFrontmatter(text);
      if (fm.description && typeof fm.description === "object") {
        const mapped = extractLocaleDescFromMap(fm.description);
        if (mapped?.description) return mapped.description;
      }
      const fromFm = pickString(fm.description || fm.description_zh || fm.description_en);
      if (fromFm) return fromFm;
      const fb = extractFallbackMarkdownMeta(text);
      if (fb.description) return fb.description;
    } catch {
      /* ignore unreadable sibling file */
    }
  }
  return "";
}

function readSkillMeta(dir, extra = {}) {
  const directFile =
    extra.filePath && fs.existsSync(extra.filePath) ? extra.filePath : null;
  const directory =
    extra.directory ||
    (directFile ? path.basename(directFile, path.extname(directFile)) : path.basename(dir));
  const skillMd = directFile || findSkillMd(dir);

  let name = directory;
  let description = "";
  let descriptionZh = "";
  let descriptionEn = "";
  let repoOwner = null;
  let repoName = null;
  let source = "local";
  let readmeUrl = null;
  let version = null;
  let license = null;
  let author = null;

  if (skillMd && fs.existsSync(skillMd)) {
    try {
      const content = fs.readFileSync(skillMd, "utf8");
      const fm = parseFrontmatter(content);
      const fb = extractFallbackMarkdownMeta(content);
      if (fm.name) name = String(fm.name).trim() || name;
      else if (fb.name) name = fb.name;

      const mapped = extractLocaleDescFromMap(fm.description);
      descriptionZh = pickString(
        fm.description_zh ||
          fm["description-zh"] ||
          fm.descriptionZh ||
          fm.description_zh_cn ||
          fm["description-zh-cn"] ||
          fm.summary_zh ||
          mapped?.descriptionZh
      );
      descriptionEn = pickString(
        fm.description_en ||
          fm["description-en"] ||
          fm.descriptionEn ||
          fm.summary_en ||
          mapped?.descriptionEn
      );
      const baseDesc = mapped
        ? mapped.description
        : pickString(fm.description) || descriptionZh || descriptionEn || fb.description || "";
      if (baseDesc) description = baseDesc;

      const metaBlock =
        fm.metadata && typeof fm.metadata === "object" && !Array.isArray(fm.metadata)
          ? fm.metadata
          : {};
      if (fm.version || metaBlock.version) {
        version = String(fm.version || metaBlock.version).trim() || null;
      }
      if (fm.license || metaBlock.license) {
        license = String(fm.license || metaBlock.license).trim() || null;
      }
      if (fm.author || metaBlock.author) {
        author = String(fm.author || metaBlock.author).trim() || null;
      }

      const repoRaw =
        fm.repo ||
        fm.repository ||
        fm.source ||
        metaBlock.repository ||
        metaBlock.repo ||
        metaBlock.source ||
        "";
      if (repoRaw && typeof repoRaw === "string" && repoRaw !== "local" && repoRaw.includes("/")) {
        const parts = repoRaw
          .replace(/^https?:\/\/[^/]+\//, "")
          .split("/")
          .filter(Boolean);
        if (parts.length >= 2) {
          repoOwner = parts[0];
          repoName = parts[1].replace(/\.git$/, "");
          source = `${repoOwner}/${repoName}`;
        }
      }
    } catch {
      /* keep defaults */
    }
  }

  // Scheme A: extract localized descriptions from sibling markdown files when available.
  if (dir && !directFile) {
    if (!descriptionZh) descriptionZh = readSiblingMarkdownDesc(dir, ZH_SKILL_FILES);
    if (!descriptionEn) descriptionEn = readSiblingMarkdownDesc(dir, EN_SKILL_FILES);
  }

  const sourceJson = dir ? path.join(dir, ".skill-source.json") : null;
  if (sourceJson && fs.existsSync(sourceJson)) {
    try {
      const s = JSON.parse(fs.readFileSync(sourceJson, "utf8"));
      if (s && s.repoOwner && s.repoName) {
        repoOwner = String(s.repoOwner).trim();
        repoName = String(s.repoName).trim();
        source = `${repoOwner}/${repoName}`;
      } else if (typeof s?.source === "string" && s.source.trim()) {
        source = s.source.trim();
      }
      if (typeof s?.readmeUrl === "string" && s.readmeUrl.trim()) {
        readmeUrl = s.readmeUrl.trim();
      }
    } catch {
      /* ignore */
    }
  }

  return {
    directory,
    name,
    description,
    descriptionZh: descriptionZh || null,
    descriptionEn: descriptionEn || null,
    source,
    repoOwner,
    repoName,
    readmeUrl,
    version,
    license,
    author,
    hasSkillMd: Boolean(skillMd && fs.existsSync(skillMd)),
  };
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
  const safeName =
    String(name || path.basename(dir))
      .replace(/[\r\n]+/g, " ")
      .trim() || path.basename(dir);
  const safeDesc = String(description || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  const content = `---\nname: ${safeName}\ndescription: ${safeDesc}\n---${rest}`;
  fs.writeFileSync(skillMd, content, "utf8");
  return skillMd;
}

/**
 * Recursively discover skills under a root directory (handles flat layouts,
 * nested sub-skills like `<skill>/styles/<subskill>/SKILL.md`, hidden `.system`/`.kits`,
 * plugin `skills/<name>/SKILL.md` packs, and optional single-file `commands/*.md`).
 */
function discoverSkillsInRoot(root, opts = {}) {
  if (!root || !fs.existsSync(root)) return [];
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 4;
  const includeCommands = opts.includeCommands === true;
  const visitedRealpaths = new Set();
  const results = [];
  const usedIds = new Set();

  const claimId = (preferred, fallbackRel) => {
    const cleanPref = sanitizeNestedId(preferred);
    if (cleanPref && !usedIds.has(cleanPref)) {
      usedIds.add(cleanPref);
      return cleanPref;
    }
    const cleanFull = sanitizeNestedId(fallbackRel);
    if (cleanFull && !usedIds.has(cleanFull)) {
      usedIds.add(cleanFull);
      return cleanFull;
    }
    let idx = 2;
    while (usedIds.has(`${cleanFull || "skill"}-${idx}`)) idx += 1;
    const unique = `${cleanFull || "skill"}-${idx}`;
    usedIds.add(unique);
    return unique;
  };

  if (includeCommands) {
    let files = [];
    try {
      files = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      files = [];
    }
    for (const ent of files) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      if (ent.name.toLowerCase() === "readme.md") continue;
      const full = path.join(root, ent.name);
      const base = ent.name.slice(0, -3);
      results.push({
        dir: root,
        filePath: full,
        directory: claimId(base, `cmd--${base}`),
        relPath: ent.name,
        parentDirectory: null,
        kind: "command",
        isNested: false,
      });
    }
  }

  function walk(dir, depth, ancestorSkill) {
    if (depth > maxDepth) return;
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedRealpaths.has(real)) return;
    visitedRealpaths.add(real);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      if (RESOURCE_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith(".") && !ALLOWED_HIDDEN_DIRS.has(ent.name)) continue;

      const full = path.join(dir, ent.name);
      if (fs.existsSync(path.join(full, ".codex-system-skills.marker"))) continue;
      let isDir = ent.isDirectory();
      if (!isDir) {
        try {
          isDir = fs.statSync(full).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;

      const skillMd = findSkillMd(full);
      let nextAncestor = ancestorSkill;
      if (skillMd) {
        const relFromRoot = path.relative(root, full).replace(/\\/g, "/");
        let directory;
        let parentDirectory = null;
        if (ancestorSkill) {
          parentDirectory = ancestorSkill.directory;
          const relFromParent = path
            .relative(ancestorSkill.dir, full)
            .replace(/\\/g, "/");
          directory = claimId(
            `${ancestorSkill.directory}--${relFromParent}`,
            relFromRoot
          );
        } else {
          directory = claimId(ent.name, relFromRoot);
        }
        const entry = {
          dir: full,
          filePath: skillMd,
          directory,
          relPath: relFromRoot,
          parentDirectory,
          kind: ancestorSkill ? "nested" : "skill",
          isNested: Boolean(ancestorSkill),
        };
        results.push(entry);
        if (!ancestorSkill) {
          nextAncestor = entry;
        }
      } else if (depth === 0 && !opts.requireSkillMd) {
        // Backward compatibility for depth-1 custom directories without SKILL.md yet,
        // unless they contain nested skills underneath (checked right below).
        const hasChildren = (() => {
          try {
            return fs
              .readdirSync(full, { withFileTypes: true })
              .some((c) => c.isDirectory() && findSkillMd(path.join(full, c.name)));
          } catch {
            return false;
          }
        })();
        if (!hasChildren) {
          results.push({
            dir: full,
            filePath: null,
            directory: claimId(ent.name, ent.name),
            relPath: ent.name,
            parentDirectory: null,
            kind: "skill",
            isNested: false,
          });
          continue;
        }
      }

      walk(full, depth + 1, nextAncestor);
    }
  }

  walk(root, 0, null);
  return results;
}

function listSkillDirs(root) {
  return discoverSkillsInRoot(root, { maxDepth: 0 }).map((item) => item.dir);
}

module.exports = {
  parseFrontmatter,
  extractFallbackMarkdownMeta,
  findSkillMd,
  sanitizeNestedId,
  readSkillMeta,
  writeSkillMd,
  discoverSkillsInRoot,
  listSkillDirs,
};
