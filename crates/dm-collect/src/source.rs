use std::collections::BTreeMap;
use std::fmt;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use anyhow::Result;
use dm_core::Tool;
use walkdir::WalkDir;

use super::{
    FileStamp, ParsedFile, Stamp, antigravity, claude, codex, cursor, dsh, kimi, omp, zcode,
};

type ParseFile = Box<dyn Fn(&Path) -> Result<ParsedFile>>;
enum Parser {
    File(fn(&Path) -> Result<ParsedFile>),
    Kimi,
}

pub(super) struct Prepared {
    pub identity: Vec<u8>,
    pub parse: ParseFile,
}

/// Local input roots, in precedence order, and a cached Cursor account feed.
pub struct Locations {
    pub homes: Vec<PathBuf>,
    pub account_cache: Option<PathBuf>,
}

impl Locations {
    #[must_use]
    pub fn new(home: PathBuf) -> Self {
        Self {
            homes: vec![home],
            account_cache: None,
        }
    }

    pub(super) fn identity(&self) -> (Vec<&[u8]>, Option<&[u8]>) {
        (
            self.homes
                .iter()
                .map(|path| path.as_os_str().as_encoded_bytes())
                .collect(),
            self.account_cache
                .as_ref()
                .map(|path| path.as_os_str().as_encoded_bytes()),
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
const KIMI: Layout = Layout::Transcripts(&["sessions"], |name| name == "wire.jsonl");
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
        Parser::File(parse_codex),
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
        Parser::File(claude::parse),
    ),
    Source::new(
        Tool::Dsh,
        "DORAMONITOR_REWRITE_DSH_HOME",
        "DSH_HOME",
        ".dsh",
        DSH,
        Parser::File(dsh::parse),
    ),
    Source::new(
        Tool::Omp,
        "DORAMONITOR_REWRITE_OMP_HOME",
        "PI_CODING_AGENT_DIR",
        ".omp/agent",
        OMP,
        Parser::File(omp::parse),
    ),
    Source::new(
        Tool::Zcode,
        "DORAMONITOR_REWRITE_ZCODE_HOME",
        "ZCODE_HOME",
        ".zcode",
        Layout::UsageDb,
        Parser::File(zcode::parse),
    ),
    Source::new(
        Tool::Cursor,
        "DORAMONITOR_REWRITE_GROK_HOME",
        "GROK_HOME",
        ".grok",
        Layout::Grok,
        Parser::File(cursor::parse),
    ),
    Source::new(
        Tool::Antigravity,
        "DORAMONITOR_REWRITE_ANTIGRAVITY_HOME",
        "GEMINI_CLI_HOME",
        ".gemini",
        Layout::Conversations,
        Parser::File(antigravity::parse),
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

    pub(super) fn discover(&self, locations: &Locations) -> Result<BTreeMap<PathBuf, Stamp>> {
        let mut files = BTreeMap::new();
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
                    if path.try_exists()? {
                        let stamp = self.stamp(locations, &path, priority)?;
                        files.insert(path, stamp);
                        found_root = true;
                    }
                    continue;
                }
                Layout::Conversations => {
                    (home.join("conversations"), 1, db_name as fn(&str) -> bool)
                }
                Layout::Grok => (
                    home.join("agent-host/sessions"),
                    2,
                    usage_name as fn(&str) -> bool,
                ),
            };
            found_root |= self.walk(locations, &paths.0, paths.1, paths.2, priority, &mut files)?;
        }
        if let Some(path) = &locations.account_cache {
            if path.try_exists()? {
                files.insert(path.clone(), self.stamp(locations, path, 0)?);
                found_root = true;
            }
        }
        if !found_root {
            return Err(SourceUnavailable.into());
        }
        Ok(files)
    }

    fn walk(
        &self,
        locations: &Locations,
        root: &Path,
        depth: usize,
        matches: fn(&str) -> bool,
        priority: usize,
        files: &mut BTreeMap<PathBuf, Stamp>,
    ) -> Result<bool> {
        if !root.try_exists()? {
            return Ok(false);
        }
        anyhow::ensure!(
            root.is_dir(),
            "usage log directory is not a directory: {}",
            root.display()
        );
        let walk = WalkDir::new(root)
            .max_depth(depth)
            .into_iter()
            .filter_entry(|entry| {
                !entry.file_type().is_dir() || entry.file_name() != "node_modules"
            });
        for entry in walk {
            let entry = entry?;
            if entry.file_type().is_file() && matches(&entry.file_name().to_string_lossy()) {
                let path = entry.into_path();
                if let std::collections::btree_map::Entry::Vacant(entry) = files.entry(path) {
                    let stamp = self.stamp(locations, entry.key(), priority)?;
                    entry.insert(stamp);
                }
            }
        }
        Ok(true)
    }

    pub(super) fn stamp(
        &self,
        locations: &Locations,
        path: &Path,
        priority: usize,
    ) -> Result<Stamp> {
        let file = FileStamp::from_metadata(&path.metadata()?)?;
        let dependencies = match self.layout {
            Layout::UsageDb => vec![optional_stamp(&wal(path))?],
            Layout::Conversations => {
                let summary = path
                    .parent()
                    .and_then(Path::parent)
                    .expect("conversation home")
                    .join("conversation_summaries.db");
                vec![
                    optional_stamp(&wal(path))?,
                    optional_stamp(&summary)?,
                    optional_stamp(&wal(&summary))?,
                ]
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
        files: &BTreeMap<PathBuf, Stamp>,
    ) -> Result<Prepared> {
        let Parser::File(parse) = self.parse else {
            let home = &locations.homes[0];
            let metadata = kimi::Metadata::load(home, files.keys())?;
            let identity = serde_json::to_vec(&metadata)?;
            let sessions = home.join("sessions");
            return Ok(Prepared {
                identity,
                parse: Box::new(move |path| {
                    kimi::parse(
                        BufReader::new(File::open(path)?),
                        &sessions,
                        path,
                        &metadata,
                    )
                }),
            });
        };
        let cache = locations.account_cache.clone();
        Ok(Prepared {
            identity: Vec::new(),
            parse: Box::new(move |path| {
                if cache.as_deref() == Some(path) {
                    cursor::parse_cache(path)
                } else {
                    parse(path)
                }
            }),
        })
    }
}

pub(super) fn wal(path: &Path) -> PathBuf {
    let mut path = path.as_os_str().to_owned();
    path.push("-wal");
    path.into()
}

fn optional_stamp(path: &Path) -> Result<Option<FileStamp>> {
    match path.metadata() {
        Ok(metadata) => Ok(Some(FileStamp::from_metadata(&metadata)?)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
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

pub(super) fn transcript(path: &Path) -> Result<impl BufRead> {
    let file = File::open(path)?;
    let reader: Box<dyn Read> = if path
        .extension()
        .is_some_and(|ext| ext == "zst" || ext == "zstd")
    {
        Box::new(zstd::stream::read::Decoder::new(file)?)
    } else {
        Box::new(file)
    };
    Ok(BufReader::new(reader))
}

fn parse_codex(path: &Path) -> Result<ParsedFile> {
    codex::parse(
        transcript(path)?,
        &path.file_name().unwrap_or_default().to_string_lossy(),
    )
}
