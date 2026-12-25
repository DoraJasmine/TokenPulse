use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::{self, BufRead};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use dm_core::Tool;

use super::{
    FileStamp, ParsedFile, ParserState, Stamp, antigravity, claude, codex, cursor, dsh, kimi, omp,
    transcript::Format, zcode,
};

type ParseSnapshot = dyn Fn(&Path) -> Result<ParsedFile>;
pub(super) type ParseLog =
    dyn Fn(&mut dyn BufRead, &Path, &mut ParsedFile, &mut ParserState) -> Result<()>;
type LogParser = fn(&mut dyn BufRead, &Path, &mut ParsedFile, &mut ParserState) -> Result<()>;

pub(super) type DiscoveredFiles = HashMap<PathBuf, DiscoveredFile>;

pub(super) struct DiscoveredFile {
    pub(super) stamp: Stamp,
    pub(super) from_listing: bool,
}

pub(super) enum DirtyPath {
    Ignore,
    RescanAll,
    File(PathBuf, usize),
}

pub(super) struct KimiMetadataCache {
    stamps: Vec<(Option<FileStamp>, Option<FileStamp>)>,
    metadata: Arc<Vec<kimi::Metadata>>,
    identity: Vec<u8>,
}

impl DiscoveredFile {
    fn current(stamp: Stamp) -> Self {
        Self {
            stamp,
            from_listing: false,
        }
    }
}

enum Parser {
    Snapshot(fn(&Path) -> Result<ParsedFile>),
    Transcript(LogParser, Format),
    Kimi,
}

pub(super) struct Prepared {
    pub identity: Vec<u8>,
    pub parser: PreparedParser,
}

pub(super) enum PreparedParser {
    Snapshot(Box<ParseSnapshot>),
    Transcript {
        parse: Box<ParseLog>,
        compressed: Format,
    },
}

/// Local input roots, in precedence order, and a cached Cursor account feed.
pub struct Locations {
    pub homes: Vec<PathBuf>,
    pub account_cache: Option<PathBuf>,
    /// Stable device id per root; empty/missing entries preserve the legacy local scope.
    pub device_ids: Vec<String>,
}

impl Locations {
    #[must_use]
    pub fn new(home: PathBuf) -> Self {
        Self {
            homes: vec![home],
            account_cache: None,
            device_ids: vec![String::new()],
        }
    }

    /// Resolve a discovered file to its configured device, preserving account cache scope.
    pub(super) fn device_for_path(&self, path: &Path) -> Option<String> {
        if self.account_cache.as_deref() == Some(path) {
            return None;
        }
        self.homes
            .iter()
            .enumerate()
            .filter(|(_, home)| strip_prefix_case_aware(path, home).is_some())
            .max_by_key(|(_, home)| home.as_os_str().len())
            .and_then(|(index, _)| self.device_ids.get(index))
            .filter(|id| !id.is_empty())
            .cloned()
    }

    pub(super) fn identity(&self) -> (Vec<&[u8]>, Vec<u8>, &[String]) {
        (
            self.homes
                .iter()
                .map(|path| path.as_os_str().as_encoded_bytes())
                .collect(),
            self.account_cache
                .as_ref()
                .map(|path| path.as_os_str().as_encoded_bytes())
                .unwrap_or_default()
                .to_vec(),
            &self.device_ids,
        )
    }
}

/// A source with no accessible data root. Keep its last committed snapshot.
#[derive(Debug)]
pub struct SourceUnavailable;

impl fmt::Display for SourceUnavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("usage data source is not installed or is unavailable")
    }
}

impl std::error::Error for SourceUnavailable {}

#[derive(Clone, Copy)]
enum Layout {
    Transcripts(&'static [&'static str], fn(&str) -> bool),
    UsageDb,
    Conversations,
    Grok,
}

/// Configuration and parsing hooks for a registered usage source.
pub struct Source {
    pub tool: Tool,
    pub override_env: &'static str,
    pub legacy_env: &'static str,
    pub default_directory: &'static str,
    layout: Layout,
    parse: Parser,
}

const CODEX: Layout = Layout::Transcripts(&["sessions", "archived_sessions"], rollout);
const KIMI: Layout = Layout::Transcripts(&["sessions"], |name| {
    matches!(name, "wire.jsonl" | "state.json")
});
const CLAUDE: Layout = Layout::Transcripts(&["projects"], jsonl);
const DSH: Layout = Layout::Transcripts(&["sessions"], |name| {
    jsonl(name) || name.ends_with(".jsonl.zstd")
});
const OMP: Layout = Layout::Transcripts(&["sessions"], jsonl);

/// All local usage sources, in display order.
pub static SOURCES: &[Source] = &[
    Source::new(
        Tool::Codex,
        "DORAMONITOR_REWRITE_CODEX_HOME",
        "CODEX_HOME",
        ".codex",
        CODEX,
        Parser::Transcript(codex::resume, Format::ZstdSnapshot),
    ),
    Source::new(
        Tool::KimiCode,
        "DORAMONITOR_REWRITE_KIMI_HOME",
        "KIMI_CODE_HOME",
        ".kimi-code",
        KIMI,
        Parser::Kimi,
    ),
    Source::new(
        Tool::ClaudeCode,
        "DORAMONITOR_REWRITE_CLAUDE_HOME",
        "CLAUDE_CONFIG_DIR",
        ".claude",
        CLAUDE,
        Parser::Transcript(claude::resume, Format::Jsonl),
    ),
    Source::new(
        Tool::Dsh,
        "DORAMONITOR_REWRITE_DSH_HOME",
        "DSH_HOME",
        ".dsh",
        DSH,
        Parser::Transcript(dsh::resume, Format::ZstdFrames),
    ),
    Source::new(
        Tool::Omp,
        "DORAMONITOR_REWRITE_OMP_HOME",
        "PI_CODING_AGENT_DIR",
        ".omp/agent",
        OMP,
        Parser::Transcript(omp::resume, Format::Jsonl),
    ),
    Source::new(
        Tool::Zcode,
        "DORAMONITOR_REWRITE_ZCODE_HOME",
        "ZCODE_HOME",
        ".zcode",
        Layout::UsageDb,
        Parser::Snapshot(zcode::parse),
    ),
    Source::new(
        Tool::Cursor,
        "DORAMONITOR_REWRITE_GROK_HOME",
        "GROK_HOME",
        ".grok",
        Layout::Grok,
        Parser::Snapshot(cursor::parse),
    ),
    Source::new(
        Tool::Antigravity,
        "DORAMONITOR_REWRITE_ANTIGRAVITY_HOME",
        "GEMINI_CLI_HOME",
        ".gemini",
        Layout::Conversations,
        Parser::Snapshot(antigravity::parse),
    ),
];

impl Source {
    const fn new(
        tool: Tool,
        override_env: &'static str,
        legacy_env: &'static str,
        default_directory: &'static str,
        layout: Layout,
        parse: Parser,
    ) -> Self {
        Self {
            tool,
            override_env,
            legacy_env,
            default_directory,
            layout,
            parse,
        }
    }

    /// Directories this source reads from, suitable for recursive OS file watches.
    #[must_use]
    pub fn watch_roots(&self, locations: &Locations) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        for home in &locations.homes {
            match self.layout {
                Layout::Transcripts(directories, _) => {
                    for directory in directories {
                        roots.push(home.join(directory));
                    }
                    if matches!(self.parse, Parser::Kimi) {
                        roots.push(home.clone());
                    }
                }
                Layout::UsageDb => roots.push(home.join("cli/db")),
                Layout::Conversations => roots.push(home.clone()),
                Layout::Grok => roots.push(home.join("agent-host/sessions")),
            }
        }
        if let Some(cache) = &locations.account_cache {
            if let Some(parent) = cache.parent() {
                roots.push(parent.to_path_buf());
            }
        }
        roots.sort();
        roots.dedup();
        roots
    }

    /// Normalize a filesystem event path to the primary tracked source file, if applicable.
    pub(super) fn classify_dirty_path(&self, locations: &Locations, path: &Path) -> DirtyPath {
        if let Some(cache) = &locations.account_cache {
            if path == cache {
                return DirtyPath::File(cache.clone(), 0);
            }
        }
        for (priority, home) in locations.homes.iter().enumerate() {
            let Some(relative) = strip_prefix_case_aware(path, home) else {
                continue;
            };
            if matches!(self.parse, Parser::Kimi)
                && path
                    .file_name()
                    .is_some_and(|name| name == "config.toml" || name == "workspaces.json")
                && relative.components().count() == 1
            {
                return DirtyPath::RescanAll;
            }
            if path.is_dir() || (!path.exists() && path.extension().is_none()) {
                if self.tracks_directory(home, &relative) {
                    return DirtyPath::RescanAll;
                }
                if path.is_dir() {
                    continue;
                }
            }
            match self.layout {
                Layout::Transcripts(directories, matches) => {
                    for directory in directories {
                        let root = home.join(directory);
                        if strip_prefix_case_aware(path, &root).is_none() {
                            continue;
                        }
                        if path
                            .components()
                            .any(|component| component.as_os_str() == "node_modules")
                        {
                            return DirtyPath::Ignore;
                        }
                        let Some(name) = path.file_name().map(|name| name.to_string_lossy()) else {
                            return DirtyPath::Ignore;
                        };
                        if !matches(&name) {
                            return DirtyPath::Ignore;
                        }
                        if matches!(self.parse, Parser::Kimi)
                            && name == "state.json"
                            && !kimi::is_state_path(&root, path)
                        {
                            return DirtyPath::Ignore;
                        }
                        return DirtyPath::File(path.to_path_buf(), priority);
                    }
                }
                Layout::UsageDb => {
                    let db = home.join("cli/db/db.sqlite");
                    if path == db || path == wal(&db) || path == shm(&db) {
                        return DirtyPath::File(db, priority);
                    }
                }
                Layout::Conversations => {
                    if let Some(primary) = classify_conversation_root_path(home, path) {
                        return DirtyPath::File(primary, priority);
                    }
                }
                Layout::Grok => {
                    let sessions = home.join("agent-host/sessions");
                    if let Ok(rel) = path.strip_prefix(&sessions) {
                        if rel.components().count() == 2 {
                            let Some(name) = path.file_name().map(|name| name.to_string_lossy())
                            else {
                                return DirtyPath::Ignore;
                            };
                            if name == "usage.json" {
                                return DirtyPath::File(path.to_path_buf(), priority);
                            }
                            if name == "meta.json" {
                                return DirtyPath::File(
                                    path.with_file_name("usage.json"),
                                    priority,
                                );
                            }
                        }
                    }
                }
            }
        }
        DirtyPath::Ignore
    }

    // Some sources watch an entire tool home for a config file or database.
    // Unrelated cache directories under those roots cannot introduce usage logs.
    fn tracks_directory(&self, home: &Path, relative: &Path) -> bool {
        let mut parts = relative.components();
        let roots = match self.layout {
            Layout::Transcripts(directories, _) => directories,
            Layout::Conversations => {
                if is_agy_sessions_container(home) {
                    // A new session home can already contain a populated database.
                    let _ = parts.next();
                }
                &["brain", "conversations"]
            }
            Layout::UsageDb | Layout::Grok => return true,
        };
        let Some(root) = parts.next() else {
            return true;
        };
        // Watchers can report the on-disk spelling on case-insensitive volumes.
        root.as_os_str()
            .to_str()
            .is_some_and(|name| roots.iter().any(|dir| name.eq_ignore_ascii_case(dir)))
    }

    pub(super) fn discover(&self, locations: &Locations) -> Result<DiscoveredFiles> {
        let mut files = HashMap::new();
        let mut found_root = false;
        for (priority, home) in locations.homes.iter().enumerate() {
            let paths = match self.layout {
                Layout::Transcripts(directories, matches) => {
                    for directory in directories {
                        found_root |= self.walk(
                            locations,
                            &home.join(directory),
                            usize::MAX,
                            matches,
                            priority,
                            &mut files,
                        )?;
                    }
                    continue;
                }
                Layout::UsageDb => {
                    let path = home.join("cli/db/db.sqlite");
                    if let Some(file) = self.optional_file(locations, &path, priority)? {
                        files.insert(path, file);
                        found_root = true;
                    }
                    continue;
                }
                Layout::Conversations => {
                    for conv_home in expand_conversation_homes(home)? {
                        let summary = conv_home.join("conversation_summaries.db");
                        if let Some(file) = self.optional_file(locations, &summary, priority)? {
                            files.insert(summary, file);
                            found_root = true;
                        }
                        found_root |= walk_antigravity_brain(&conv_home, priority, &mut files)?;
                        found_root |= self.walk(
                            locations,
                            &conv_home.join("conversations"),
                            1,
                            db_name,
                            priority,
                            &mut files,
                        )?;
                    }
                    continue;
                }
                Layout::Grok => (
                    home.join("agent-host/sessions"),
                    2,
                    usage_name as fn(&str) -> bool,
                ),
            };
            found_root |= self.walk(locations, &paths.0, paths.1, paths.2, priority, &mut files)?;
        }
        if let Some(path) = &locations.account_cache
            && let Some(file) = self.optional_file(locations, path, 0)?
        {
            files.insert(path.clone(), file);
            found_root = true;
        }
        if !found_root {
            return Err(SourceUnavailable.into());
        }
        Ok(files)
    }

    fn optional_file(
        &self,
        locations: &Locations,
        path: &Path,
        priority: usize,
    ) -> Result<Option<DiscoveredFile>> {
        let Some(file) = optional_stamp(path)? else {
            return Ok(None);
        };
        let stamp = self.stamp_with_file(locations, path, priority, file)?;
        Ok(Some(DiscoveredFile::current(stamp)))
    }

    fn walk(
        &self,
        locations: &Locations,
        root: &Path,
        depth: usize,
        matches: fn(&str) -> bool,
        priority: usize,
        files: &mut DiscoveredFiles,
    ) -> Result<bool> {
        let root_meta = match fs::metadata(root) {
            Ok(metadata) => metadata,
            Err(error) if is_missing(&error) => return Ok(false),
            Err(error) => {
                return Err(error).with_context(|| format!("stat {}", root.display()));
            }
        };
        anyhow::ensure!(
            root_meta.is_dir(),
            "usage log directory is not a directory: {}",
            root.display()
        );
        let mut stack = vec![(root.to_path_buf(), 0usize)];
        while let Some((dir, current_depth)) = stack.pop() {
            // A partial listing cannot prove that previously indexed files disappeared.
            let entries =
                fs::read_dir(&dir).with_context(|| format!("reading {}", dir.display()))?;
            for entry in entries {
                let entry = entry?;
                let file_type = entry.file_type()?;
                if file_type.is_dir() {
                    if current_depth + 1 < depth && entry.file_name() != "node_modules" {
                        stack.push((entry.path(), current_depth + 1));
                    }
                    continue;
                }
                if !file_type.is_file() {
                    continue;
                }
                let file_name = entry.file_name();
                let Some(name_str) = file_name.to_str() else {
                    if !matches(&file_name.to_string_lossy()) {
                        continue;
                    }
                    let path = entry.path();
                    self.insert_discovered(locations, root, &entry, path, priority, files)?;
                    continue;
                };
                if !matches(name_str) {
                    continue;
                }
                let path = entry.path();
                if matches!(self.parse, Parser::Kimi)
                    && name_str == "state.json"
                    && !kimi::is_state_path(root, &path)
                {
                    continue;
                }
                self.insert_discovered(locations, root, &entry, path, priority, files)?;
            }
        }
        Ok(true)
    }

    fn insert_discovered(
        &self,
        locations: &Locations,
        _root: &Path,
        entry: &fs::DirEntry,
        path: PathBuf,
        priority: usize,
        files: &mut DiscoveredFiles,
    ) -> Result<()> {
        if files.contains_key(&path) {
            return Ok(());
        }
        #[cfg(windows)]
        let listed = listing_file_stamp(entry)?;
        #[cfg(not(windows))]
        let listed: Option<FileStamp> = {
            let _ = entry;
            None
        };
        let file = match listed {
            Some(file) => DiscoveredFile {
                stamp: self.stamp_with_file(locations, &path, priority, file)?,
                from_listing: true,
            },
            None => DiscoveredFile::current(self.stamp(locations, &path, priority)?),
        };
        files.insert(path, file);
        Ok(())
    }

    pub(super) fn stamp(
        &self,
        locations: &Locations,
        path: &Path,
        priority: usize,
    ) -> Result<Stamp> {
        let file = FileStamp::from_metadata(&path.metadata()?)?;
        self.stamp_with_file(locations, path, priority, file)
    }

    fn stamp_with_file(
        &self,
        locations: &Locations,
        path: &Path,
        priority: usize,
        file: FileStamp,
    ) -> Result<Stamp> {
        let dependencies = match self.layout {
            Layout::UsageDb => vec![optional_stamp(&wal(path))?],
            Layout::Conversations if path.extension().is_some_and(|ext| ext == "db") => {
                let mut deps = vec![optional_stamp(&wal(path))?];
                if path
                    .file_name()
                    .is_some_and(|name| name == "conversation_summaries.db")
                    && let Some(parent) = path.parent()
                {
                    deps.extend(swarm_members_stamps(parent));
                }
                deps
            }
            Layout::Grok if locations.account_cache.as_deref() != Some(path) => {
                vec![optional_stamp(&path.with_file_name("meta.json"))?]
            }
            _ => Vec::new(),
        };
        Ok(Stamp {
            file,
            dependencies,
            priority,
        })
    }

    pub(super) const fn order_by_mtime(&self) -> bool {
        matches!(
            self.tool,
            Tool::Codex | Tool::KimiCode | Tool::Dsh | Tool::Omp
        )
    }

    pub(super) fn prepare(
        &self,
        locations: &Locations,
        kimi_cache: &mut Option<KimiMetadataCache>,
    ) -> Result<Prepared> {
        let prepared = match self.parse {
            Parser::Kimi => {
                let roots = locations
                    .homes
                    .iter()
                    .map(|home| home.join("sessions"))
                    .collect::<Vec<_>>();
                let stamps: Vec<_> = locations
                    .homes
                    .iter()
                    .map(|home| {
                        Ok((
                            optional_stamp(&home.join("config.toml"))?,
                            optional_stamp(&home.join("workspaces.json"))?,
                        ))
                    })
                    .collect::<Result<_>>()?;
                let cached = match kimi_cache.as_ref() {
                    Some(cached) if cached.stamps == stamps => {
                        (Arc::clone(&cached.metadata), cached.identity.clone())
                    }
                    _ => {
                        let metadata = Arc::new(
                            locations
                                .homes
                                .iter()
                                .map(|home| kimi::Metadata::load(home))
                                .collect::<Result<Vec<_>>>()?,
                        );
                        let identity = serde_json::to_vec(metadata.as_ref())?;
                        *kimi_cache = Some(KimiMetadataCache {
                            stamps,
                            metadata: Arc::clone(&metadata),
                            identity: identity.clone(),
                        });
                        (metadata, identity)
                    }
                };
                let (metadata, identity) = cached;
                Prepared {
                    identity,
                    parser: PreparedParser::Transcript {
                        parse: Box::new(move |reader, path, parsed, state| {
                            let (root, metadata) = roots
                                .iter()
                                .zip(metadata.iter())
                                .find(|(root, _)| path.starts_with(root))
                                .ok_or_else(|| {
                                    anyhow::anyhow!("Kimi input outside configured sources")
                                })?;
                            kimi::resume(reader, root, path, metadata, parsed, state)
                        }),
                        compressed: Format::Jsonl,
                    },
                }
            }
            Parser::Transcript(parse, compressed) => Prepared {
                identity: Vec::new(),
                parser: PreparedParser::Transcript {
                    parse: Box::new(parse),
                    compressed,
                },
            },
            Parser::Snapshot(parse) => {
                let cache = locations.account_cache.clone();
                Prepared {
                    identity: Vec::new(),
                    parser: PreparedParser::Snapshot(Box::new(move |path| {
                        if cache.as_deref() == Some(path) {
                            cursor::parse_cache(path)
                        } else {
                            parse(path)
                        }
                    })),
                }
            }
        };
        Ok(prepared)
    }
}

pub(super) fn wal(path: &Path) -> PathBuf {
    let mut path = path.as_os_str().to_owned();
    path.push("-wal");
    path.into()
}

pub(super) fn shm(path: &Path) -> PathBuf {
    let mut path = path.as_os_str().to_owned();
    path.push("-shm");
    path.into()
}

fn is_agy_sessions_container(home: &Path) -> bool {
    home.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("agy-sessions"))
}

fn expand_conversation_homes(home: &Path) -> Result<Vec<PathBuf>> {
    if !is_agy_sessions_container(home) {
        return Ok(vec![home.to_path_buf()]);
    }
    let entries = match fs::read_dir(home) {
        Ok(entries) => entries,
        Err(error) if is_missing(&error) => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("reading {}", home.display())),
    };
    let mut homes = Vec::new();
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            homes.push(entry.path());
        }
    }
    homes.sort_unstable();
    Ok(homes)
}

fn classify_conversation_root_path(home: &Path, path: &Path) -> Option<PathBuf> {
    if is_agy_sessions_container(home) {
        let rel = path.strip_prefix(home).ok()?;
        let child = rel.components().next()?;
        let conv_home = home.join(child.as_os_str());
        return classify_conversation_path(&conv_home, path);
    }
    classify_conversation_path(home, path)
}

fn classify_conversation_path(home: &Path, path: &Path) -> Option<PathBuf> {
    let summary = home.join("conversation_summaries.db");
    if path == summary || path == wal(&summary) || path == shm(&summary) {
        return Some(summary);
    }
    let conv_dir = home.join("conversations");
    if let Ok(rel) = path.strip_prefix(&conv_dir)
        && rel.components().count() == 1
    {
        let primary = strip_sqlite_sidecar(path);
        if primary
            .file_name()
            .is_some_and(|name| db_name(&name.to_string_lossy()))
        {
            return Some(primary);
        }
    }
    let brain_dir = home.join("brain");
    if let Some(rel) = strip_prefix_case_aware(path, &brain_dir) {
        let parts: Vec<_> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect();
        if parts.len() == 4
            && parts[1] == ".system_generated"
            && parts[2] == "logs"
            && parts[3] == "transcript.jsonl"
        {
            return Some(path.to_path_buf());
        }
        if parts.len() == 4
            && parts[1] == ".system_generated"
            && parts[2] == "swarm"
            && parts[3] == "members.json"
        {
            return Some(summary);
        }
    }
    None
}

fn swarm_entry_fingerprint(dir_name: &std::ffi::OsStr, size: u64) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in dir_name.as_encoded_bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash ^= 0xff;
    hash = hash.wrapping_mul(0x0100_0000_01b3);
    for byte in size.to_le_bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn swarm_members_stamps(home: &Path) -> Vec<Option<FileStamp>> {
    let brain_dir = home.join("brain");
    let Ok(entries) = fs::read_dir(brain_dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<_> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|ft| ft.is_dir()))
        .map(|entry| (entry.file_name(), entry.path()))
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    let mut stamps = Vec::new();
    for (dir_name, dir_path) in dirs {
        let sys_dir = dir_path.join(".system_generated");
        let swarm_dir = sys_dir.join("swarm");
        let members_path = swarm_dir.join("members.json");
        // Probe the leaf first so non-swarm conversations cost a single syscall.
        let Ok(meta) = fs::symlink_metadata(&members_path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > antigravity::MAX_SWARM_MEMBERS_BYTES {
            continue;
        }
        // `symlink_metadata` only skips the leaf link; reject symlinked intermediates too.
        if ![&sys_dir, &swarm_dir]
            .into_iter()
            .all(|dir| fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_dir()))
        {
            continue;
        }
        let Ok(mut stamp) = FileStamp::from_metadata(&meta) else {
            continue;
        };
        stamp.size = swarm_entry_fingerprint(&dir_name, stamp.size);
        stamps.push(Some(stamp));
    }
    stamps
}

fn strip_prefix_case_aware(path: &Path, prefix: &Path) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(prefix) {
        return Some(rel.to_path_buf());
    }
    #[cfg(any(windows, target_os = "macos"))]
    {
        let mut path_iter = path.components();
        for prefix_comp in prefix.components() {
            let path_comp = path_iter.next()?;
            if !path_comp
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&prefix_comp.as_os_str().to_string_lossy())
            {
                return None;
            }
        }
        Some(path_iter.as_path().to_path_buf())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

fn strip_sqlite_sidecar(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    for suffix in ["-wal", "-shm"] {
        if let Some(base) = text.strip_suffix(suffix) {
            return PathBuf::from(base);
        }
    }
    path.to_path_buf()
}

pub(super) fn is_missing(error: &io::Error) -> bool {
    // A disconnected WSL/UNC share may also map to NotFound on Windows.
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(53 | 67 | 1231)) {
        return false;
    }
    error.kind() == io::ErrorKind::NotFound
}

fn optional_stamp(path: &Path) -> Result<Option<FileStamp>> {
    match path.metadata() {
        Ok(metadata) => Ok(Some(FileStamp::from_metadata(&metadata)?)),
        Err(err) if is_missing(&err) => Ok(None),
        Err(err) => Err(err).with_context(|| format!("stat {}", path.display())),
    }
}

#[cfg(windows)]
fn listing_file_stamp(entry: &fs::DirEntry) -> Result<Option<FileStamp>> {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    // `DirEntry::metadata` on Windows reuses the WIN32_FIND_DATA returned by
    // directory enumeration without a second stat syscall. Reparse points still
    // need a live stat.
    let metadata = entry.metadata()?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Ok(None);
    }
    Ok(Some(FileStamp::from_metadata(&metadata)?))
}

#[expect(
    clippy::case_sensitive_file_extension_comparisons,
    reason = "preserve the legacy source matcher"
)]
fn jsonl(name: &str) -> bool {
    name.ends_with(".jsonl")
}
fn rollout(name: &str) -> bool {
    [".jsonl", ".jsonl.zst", ".jsonl.zstd"]
        .iter()
        .any(|suffix| name.ends_with(suffix))
}
#[expect(
    clippy::case_sensitive_file_extension_comparisons,
    reason = "preserve the legacy source matcher"
)]
fn db_name(name: &str) -> bool {
    name.ends_with(".db")
}
fn usage_name(name: &str) -> bool {
    name == "usage.json"
}

fn walk_antigravity_brain(
    home: &Path,
    priority: usize,
    files: &mut DiscoveredFiles,
) -> Result<bool> {
    let brain_dir = home.join("brain");
    let entries = match std::fs::read_dir(&brain_dir) {
        Ok(entries) => entries,
        Err(error) if is_missing(&error) => return Ok(false),
        Err(error) => {
            return Err(error).with_context(|| format!("reading {}", brain_dir.display()));
        }
    };
    for entry in entries {
        let entry = entry?;
        if !entry.file_type()?.is_dir() || entry.file_name().to_str().is_none() {
            continue;
        }
        let path = entry.path().join(".system_generated/logs/transcript.jsonl");
        match path.symlink_metadata() {
            Ok(metadata) if metadata.is_file() => {
                files.insert(
                    path,
                    DiscoveredFile::current(Stamp {
                        file: FileStamp::from_metadata(&metadata)?,
                        dependencies: Vec::new(),
                        priority,
                    }),
                );
            }
            Ok(_) => {}
            Err(error) if is_missing(&error) => {}
            Err(error) => return Err(error).with_context(|| format!("stat {}", path.display())),
        }
    }
    Ok(true)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_missing_paths_are_deletions() {
        assert!(is_missing(&io::ErrorKind::NotFound.into()));
        assert!(!is_missing(&io::ErrorKind::PermissionDenied.into()));
        assert!(!is_missing(&io::ErrorKind::TimedOut.into()));
        #[cfg(windows)]
        for code in [53, 67, 1231] {
            assert!(!is_missing(&io::Error::from_raw_os_error(code)));
        }
    }

    #[test]
    fn wsl_roots_map_to_device_without_touching_local_or_account_cache() {
        let root = PathBuf::from(r"\\wsl.localhost\Ubuntu\home\test");
        let nested = root.join("sessions").join("rollout.jsonl");
        let local = PathBuf::from(r"C:\Users\test\.codex");
        let local_file = local.join("sessions").join("rollout.jsonl");
        let cache = PathBuf::from(r"C:\Users\test\cursor-usage.json");
        let locations = Locations {
            homes: vec![root, local.clone()],
            account_cache: Some(cache.clone()),
            device_ids: vec!["wsl:Ubuntu:test".into(), String::new()],
        };
        assert_eq!(
            locations.device_for_path(&nested).as_deref(),
            Some("wsl:Ubuntu:test")
        );
        assert_eq!(locations.device_for_path(&local_file), None);
        assert_eq!(locations.device_for_path(&cache), None);
    }

    #[test]
    fn broad_home_watches_ignore_cache_directories_but_detect_new_logs() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let locations = Locations::new(temp.path().to_path_buf());
        let cache = temp.path().join("cache/entries");
        fs::create_dir_all(&cache)?;
        for (tool, subdir) in [
            (Tool::KimiCode, "sessions/project"),
            (Tool::Antigravity, "brain/new-session"),
        ] {
            let source = SOURCES
                .iter()
                .find(|s| s.tool == tool)
                .expect("registered source");
            let log_dir = temp.path().join(subdir);
            fs::create_dir_all(&log_dir)?;
            assert!(matches!(
                source.classify_dirty_path(&locations, &cache),
                DirtyPath::Ignore
            ));
            assert!(matches!(
                source.classify_dirty_path(&locations, &log_dir),
                DirtyPath::RescanAll
            ));
        }
        Ok(())
    }

    #[test]
    fn optional_database_discovery_tracks_wal_changes_and_missing_roots() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = SOURCES
            .iter()
            .find(|s| s.tool == Tool::Zcode)
            .expect("zcode source");
        let locations = Locations::new(temp.path().to_path_buf());
        let db = temp.path().join("cli/db/db.sqlite");
        fs::create_dir_all(db.parent().expect("database directory"))?;
        fs::write(&db, b"db")?;
        let first = source.discover(&locations)?;
        assert_eq!(first[&db].stamp.dependencies, [None]);
        fs::write(wal(&db), b"wal")?;
        let next = source.discover(&locations)?;
        assert_eq!(next[&db].stamp.file, first[&db].stamp.file);
        assert_eq!(
            next[&db].stamp.dependencies[0].as_ref().map(|s| s.size),
            Some(3)
        );

        fs::remove_file(&db)?;
        assert!(source.discover(&locations).is_err());
        Ok(())
    }

    #[test]
    fn dynamically_discovers_new_orca_agy_sessions_subdirectories() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let agy_sessions = temp.path().join(".orca").join("agy-sessions");
        let source = SOURCES
            .iter()
            .find(|s| s.tool == Tool::Antigravity)
            .expect("antigravity source");
        let locations = Locations::new(agy_sessions.clone());

        // Before Orca creates any session directories, discovery returns SourceUnavailable cleanly.
        assert!(source.discover(&locations).is_err());

        // Orca creates a brand-new session hash directory AFTER startup.
        let session_dir = agy_sessions.join("f0de578267cfc8c5d0ead2c2696a7bf0");
        let conv_db = session_dir.join("conversations").join("chat-1.db");
        fs::create_dir_all(conv_db.parent().unwrap())?;
        fs::write(&conv_db, b"")?;

        assert!(matches!(
            source.classify_dirty_path(&locations, &session_dir),
            DirtyPath::RescanAll
        ));
        let discovered = source.discover(&locations)?;
        assert!(discovered.contains_key(&conv_db));
        assert!(matches!(
            source.classify_dirty_path(&locations, &wal(&conv_db)),
            DirtyPath::File(ref p, 0) if p == &conv_db
        ));
        Ok(())
    }

    #[test]
    fn swarm_members_json_maps_to_summary_db() {
        let home = PathBuf::from("agy-home");
        let summary = home.join("conversation_summaries.db");
        let members = home
            .join("brain")
            .join("coord-a")
            .join(".system_generated")
            .join("swarm")
            .join("members.json");
        assert_eq!(classify_conversation_path(&home, &members), Some(summary));
        let other = members.with_file_name("other.json");
        assert_eq!(classify_conversation_path(&home, &other), None);
        let too_deep = home
            .join("brain")
            .join("coord-a")
            .join("nested")
            .join(".system_generated")
            .join("swarm")
            .join("members.json");
        assert_eq!(classify_conversation_path(&home, &too_deep), None);
    }

    #[test]
    fn swarm_members_stamps_include_dir_name_and_enforce_size_limit() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let write_members = |dir_name: &str, bytes: &[u8]| -> Result<PathBuf> {
            let dir = temp
                .path()
                .join("brain")
                .join(dir_name)
                .join(".system_generated")
                .join("swarm");
            fs::create_dir_all(&dir)?;
            let path = dir.join("members.json");
            fs::write(&path, bytes)?;
            Ok(path)
        };

        let payload = br#"{"members":{}}"#;
        let path_a = write_members("coord-a", payload)?;
        let mtime_a = fs::metadata(&path_a)?.modified()?;
        let stamps_a = swarm_members_stamps(temp.path());
        assert_eq!(stamps_a.len(), 1);

        // Delete coord-a and add coord-b with the exact same byte length and mtime.
        fs::remove_dir_all(temp.path().join("brain").join("coord-a"))?;
        let path_b = write_members("coord-b", payload)?;
        fs::OpenOptions::new()
            .write(true)
            .open(&path_b)?
            .set_modified(mtime_a)?;
        let stamps_b = swarm_members_stamps(temp.path());
        assert_eq!(stamps_b.len(), 1);
        assert_ne!(
            stamps_a, stamps_b,
            "stamps must incorporate dir_name so delete-A/add-B is never missed"
        );

        // Oversized members.json (> 2 MiB) must be ignored.
        let oversized_len = usize::try_from(antigravity::MAX_SWARM_MEMBERS_BYTES + 1)?;
        write_members("coord-oversized", &vec![b' '; oversized_len])?;
        let stamps_with_oversized = swarm_members_stamps(temp.path());
        assert_eq!(stamps_with_oversized, stamps_b);
        Ok(())
    }
}
