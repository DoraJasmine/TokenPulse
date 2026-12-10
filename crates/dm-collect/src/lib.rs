//! Incremental local scans for the supported usage sources.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::Metadata;
use std::io::BufRead;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use chrono::{DateTime, Local};
use dm_core::{
    CheckpointUpdate, Record, RecordMetadata, ScanCheckpoint, Tokens, Tool, ToolEvent, local_day,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

mod antigravity;
mod claude;
mod codex;
mod cursor;
mod dsh;
mod identity;
mod kimi;
mod omp;
mod source;
mod zcode;

use source::transcript;
pub use source::{Locations, SOURCES, Source, SourceUnavailable};

// Bump when a parser or the checkpoint payload changes the stored contributions.
const CACHE_FORMAT: u32 = 2;
const RACY_WINDOW: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
enum Signature {
    Codex(String),
    Kimi(String, i64, Tokens),
    Native(String),
}

#[derive(Default, PartialEq, Serialize, Deserialize)]
struct ParsedFile {
    records: Vec<(Option<Signature>, Record)>,
    events: Vec<ToolEvent>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct FileStamp {
    modified: SystemTime,
    size: u64,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    file: FileStamp,
    dependencies: Vec<Option<FileStamp>>,
    priority: usize,
}

impl FileStamp {
    fn from_metadata(metadata: &Metadata) -> Result<Self> {
        Ok(Self {
            modified: metadata.modified()?,
            size: metadata.len(),
        })
    }

    fn is_racy(&self) -> bool {
        self.modified
            .elapsed()
            .map_or(true, |elapsed| elapsed < RACY_WINDOW)
    }
}

#[derive(PartialEq, Serialize, Deserialize)]
struct CachedFile {
    stamp: Stamp,
    parsed: ParsedFile,
}

/// One provider's complete, deduplicated result and its corresponding cache delta.
pub struct Batch {
    pub tool: Tool,
    pub records: Vec<Record>,
    pub events: Vec<ToolEvent>,
    pub checkpoint: CheckpointUpdate,
}

/// Cache parsed files and publish a complete snapshot when sources change.
pub struct Collector {
    source: &'static Source,
    locations: Locations,
    cache: BTreeMap<Vec<u8>, CachedFile>,
    identity: Option<Vec<u8>>,
    reset: bool,
    changed: BTreeSet<Vec<u8>>,
    removed: BTreeSet<Vec<u8>>,
}

impl Collector {
    /// Select a registered provider and the directory it scans.
    #[must_use]
    pub fn new(source: &'static Source, home: PathBuf) -> Self {
        Self::with_locations(source, Locations::new(home))
    }

    /// Select configured roots and companion files for one source.
    #[must_use]
    pub fn with_locations(source: &'static Source, locations: Locations) -> Self {
        Self {
            source,
            locations,
            cache: BTreeMap::new(),
            identity: None,
            reset: true,
            changed: BTreeSet::new(),
            removed: BTreeSet::new(),
        }
    }

    /// Restore file contributions committed with a previous usage snapshot.
    ///
    /// # Errors
    ///
    /// Returns a decoding error for stale or invalid cache payloads. A fresh
    /// collector can rebuild in that case while the committed usage remains readable.
    pub fn restore(&mut self, checkpoint: ScanCheckpoint) -> Result<()> {
        let files = checkpoint
            .files
            .into_iter()
            .map(|(key, payload)| Ok((key, serde_json::from_slice(&payload)?)))
            .collect::<Result<_>>()?;
        self.cache = files;
        self.identity = Some(checkpoint.identity);
        self.applied();
        Ok(())
    }

    /// Clear pending changes after SQLite has committed both rows and cache.
    pub fn applied(&mut self) {
        self.reset = false;
        self.changed.clear();
        self.removed.clear();
    }

    /// Collect an updated provider snapshot, or return `None` if it is unchanged.
    ///
    /// # Errors
    ///
    /// Returns an error if a source directory or rollout cannot be read completely.
    /// The committed snapshot remains in the store and pending changes can be retried.
    pub fn scan(&mut self) -> Result<Option<Batch>> {
        let files = self.source.discover(&self.locations)?;
        let prepared = self.source.prepare(&self.locations, &files)?;
        let identity = serde_json::to_vec(&(
            CACHE_FORMAT,
            self.locations.identity(),
            Local::now().offset().local_minus_utc(),
            &prepared.identity,
        ))?;
        if self.identity.as_ref() != Some(&identity) {
            self.cache.clear();
            self.changed.clear();
            self.removed.clear();
            self.identity = Some(identity.clone());
            self.reset = true;
        }

        let keys: BTreeSet<_> = files
            .keys()
            .map(|path| path.as_os_str().as_encoded_bytes())
            .collect();
        self.cache.retain(|key, _| {
            let exists = keys.contains(key.as_slice());
            if !exists {
                self.changed.remove(key);
                self.removed.insert(key.clone());
            }
            exists
        });
        for (path, stamp) in files {
            let key = path.as_os_str().as_encoded_bytes();
            let cached = self.cache.get(key);
            if cached.is_some_and(|file| file.stamp == stamp)
                && !stamp.file.is_racy()
                && !stamp.dependencies.iter().flatten().any(FileStamp::is_racy)
            {
                continue;
            }
            let parsed = (prepared.parse)(&path).with_context(|| {
                format!("could not read usage metadata from {}", path.display())
            })?;
            let after = self.source.stamp(&self.locations, &path, stamp.priority)?;
            anyhow::ensure!(stamp == after, "usage log changed during scan");
            let file = CachedFile { stamp, parsed };
            if cached != Some(&file) {
                self.cache.insert(key.to_vec(), file);
                self.changed.insert(key.to_vec());
                self.removed.remove(key);
            }
        }
        if !self.reset && self.changed.is_empty() && self.removed.is_empty() {
            return Ok(None);
        }

        let mut ordered: Vec<_> = self.cache.iter().collect();
        ordered.sort_unstable_by(|(left_path, left), (right_path, right)| {
            left.stamp
                .priority
                .cmp(&right.stamp.priority)
                .then_with(|| {
                    if self.source.order_by_mtime() {
                        left.stamp.file.modified.cmp(&right.stamp.file.modified)
                    } else {
                        std::cmp::Ordering::Equal
                    }
                })
                .then_with(|| left_path.cmp(right_path))
        });
        let mut seen = HashSet::new();
        let mut records = Vec::new();
        let mut events = Vec::new();
        for (_, file) in ordered {
            for (signature, record) in &file.parsed.records {
                if signature.as_ref().is_none_or(|key| seen.insert(key)) {
                    records.push(record.clone());
                }
            }
            events.extend(file.parsed.events.iter().cloned());
        }
        if self.source.tool == Tool::Cursor {
            cursor::reconcile(&mut records);
        }

        let changed = self
            .changed
            .iter()
            .map(|key| {
                let file = self.cache.get(key).context("changed source is missing")?;
                Ok((key.clone(), serde_json::to_vec(file)?))
            })
            .collect::<Result<_>>()?;
        let checkpoint = CheckpointUpdate {
            identity,
            reset: self.reset,
            changed,
            removed: self.removed.iter().cloned().collect(),
        };
        Ok(Some(Batch {
            tool: self.source.tool,
            records,
            events,
            checkpoint,
        }))
    }
}

// Parse metadata-bearing lines only. Ignore malformed JSON and incomplete tails.
fn for_each_event(
    mut reader: impl BufRead,
    kinds: &[&str],
    mut f: impl FnMut(&Value),
) -> Result<()> {
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? != 0 {
        let text = String::from_utf8_lossy(&line);
        if kinds.iter().any(|kind| text.contains(kind)) {
            if let Ok(event) = serde_json::from_str(&text) {
                f(&event);
            }
        }
        line.clear();
    }
    Ok(())
}

fn integer(value: &Value) -> i64 {
    value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .unwrap_or(0)
        .max(0)
}

fn count(value: &Value, key: &str) -> i64 {
    integer(&value[key])
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|value| !value.is_empty())
}

fn timestamp(value: &Value) -> i64 {
    value
        .as_str()
        .and_then(|text| DateTime::parse_from_rfc3339(text).ok())
        .map_or_else(|| integer(value), |date| date.timestamp_millis().max(0))
}

fn usage_record(
    tool: Tool,
    time: i64,
    model: &str,
    project: Option<&str>,
    session: Option<&str>,
    native_id: Option<String>,
    tokens: Tokens,
) -> Record {
    let (workspace_key, workspace_name) = workspace(project);
    Record {
        tool,
        time,
        day: local_day(time),
        model: model.into(),
        model_display: model.into(),
        model_resolved: model.into(),
        workspace_key,
        workspace_name,
        session: session.map(str::to_owned),
        native_id,
        tokens,
        cache_creation_short: None,
        cache_creation_long: None,
        requests: 1,
        rate_key: None,
        metadata: RecordMetadata::default(),
    }
}

fn workspace(project: Option<&str>) -> (String, String) {
    let Some(project) = project.map(str::trim).filter(|path| !path.is_empty()) else {
        return ("__unknown__".into(), "未知工作区".into());
    };
    let mut key = project.to_owned();
    let bytes = key.as_bytes();
    if bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
        && bytes
            .get(2)
            .is_none_or(|&byte| matches!(byte, b'/' | b'\\'))
    {
        key[..1].make_ascii_uppercase();
        key = key.replace('/', "\\");
        key.truncate(key.trim_end_matches('\\').len());
        if key.len() == 2 {
            key.push('\\');
        }
    }
    let name = basename(&key).to_owned();
    (key, name)
}

fn basename(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File, FileTimes};
    use std::io::Cursor;
    use std::path::Path;
    use std::time::{Duration, SystemTime};

    use anyhow::Result;
    use dm_core::{ScanCheckpoint, Tool};
    use serde_json::json;

    use super::{Collector, SOURCES};

    fn collector(tool: Tool, path: &Path) -> Collector {
        let source = SOURCES
            .iter()
            .find(|source| source.tool == tool)
            .expect("registered tool");
        Collector::new(source, path.to_path_buf())
    }

    #[test]
    fn codex_reads_each_frame_in_a_compressed_archive() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let archive = temp.path().join("archived_sessions");
        fs::create_dir(&archive)?;
        let mut compressed = Vec::new();
        for id in ["response-1", "response-2"] {
            let line = json!({
                "type": "token_usage_record",
                "timestamp": "2026-12-01T00:00:00Z",
                "payload": { "response_id": id, "usage": { "input_tokens": 100 } }
            });
            compressed.extend(zstd::stream::encode_all(
                Cursor::new(format!("{line}\n")),
                0,
            )?);
        }
        fs::write(archive.join("rollout.jsonl.zst"), compressed)?;
        let mut collector = collector(Tool::Codex, temp.path());
        let batch = collector.scan()?.expect("first scan produces a batch");
        assert_eq!(batch.records.len(), 2);
        collector.applied();
        assert!(collector.scan()?.is_none());
        Ok(())
    }

    #[test]
    fn kimi_rescans_when_a_log_is_truncated_or_removed() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let session = temp.path().join("sessions/project/session-a/agents/main");
        fs::create_dir_all(&session)?;
        let wire = session.join("wire.jsonl");
        let line = |time| {
            json!({
                "type": "usage.record", "usageScope": "turn", "time": time,
                "model": "kimi-k3", "usage": { "inputOther": 100 }
            })
        };
        fs::write(&wire, format!("{}\n{}\n", line(1), line(2)))?;
        let mut collector = collector(Tool::KimiCode, temp.path());
        assert_eq!(collector.scan()?.expect("first scan").records.len(), 2);
        collector.applied();

        fs::write(&wire, format!("{}\n", line(1)))?;
        assert_eq!(collector.scan()?.expect("file truncated").records.len(), 1);
        collector.applied();
        fs::remove_file(wire)?;
        let removed = collector.scan()?.expect("file removed");
        assert_eq!(removed.records, Vec::<dm_core::Record>::new());
        assert_eq!(removed.checkpoint.removed.len(), 1);
        Ok(())
    }

    #[test]
    fn warm_scan_reuses_files_and_retries_uncommitted_changes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sessions = temp.path().join("sessions");
        fs::create_dir(&sessions)?;
        let codex_line = |id| {
            format!(
                "{}\n",
                json!({
                    "type": "token_usage_record",
                    "timestamp": "2026-12-01T00:00:00Z",
                    "payload": { "response_id": id, "usage": { "input_tokens": 100 } }
                })
            )
        };
        let first = sessions.join("a.jsonl");
        let second = sessions.join("b.jsonl");
        let stable = SystemTime::now() - Duration::from_secs(30);
        for (path, id) in [(&first, "first"), (&second, "second")] {
            fs::write(path, codex_line(id))?;
            File::options()
                .write(true)
                .open(path)?
                .set_times(FileTimes::new().set_modified(stable))?;
        }
        let mut cold = collector(Tool::Codex, temp.path());
        let checkpoint = cold.scan()?.expect("initial scan").checkpoint;
        assert_eq!(checkpoint.changed.len(), 2);
        let mut warm = collector(Tool::Codex, temp.path());
        warm.restore(ScanCheckpoint {
            identity: checkpoint.identity,
            files: checkpoint.changed,
        })?;
        assert!(warm.scan()?.is_none());

        fs::write(&first, codex_line("first") + &codex_line("third"))?;
        let batch = warm.scan()?.expect("changed log");
        assert_eq!(batch.records.len(), 3);
        assert_eq!(batch.checkpoint.changed.len(), 1);
        assert!(!batch.checkpoint.reset);
        // Leaving a batch unacknowledged simulates a failed database commit.
        let retry = warm.scan()?.expect("retry after failed commit");
        assert_eq!(retry.checkpoint.changed, batch.checkpoint.changed);
        warm.applied();
        assert!(warm.scan()?.is_none());
        Ok(())
    }

    #[test]
    fn a_cached_duplicate_takes_over_when_its_first_copy_is_removed() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sessions = temp.path().join("sessions");
        fs::create_dir(&sessions)?;
        let active = sessions.join("active.jsonl");
        let copied = sessions.join("copied.jsonl");
        let usage = json!({
            "type": "token_usage_record",
            "timestamp": "2026-12-01T00:00:00Z",
            "payload": { "response_id": "response", "usage": { "input_tokens": 100 } }
        });
        let stable = SystemTime::now() - Duration::from_secs(30);
        for (file, cwd, modified) in [
            (&active, "/first", stable),
            (&copied, "/second", stable + Duration::from_secs(1)),
        ] {
            let context =
                json!({ "type": "turn_context", "payload": { "model": "gpt-5.6", "cwd": cwd } });
            fs::write(file, format!("{context}\n{usage}\n"))?;
            File::options()
                .write(true)
                .open(file)?
                .set_times(FileTimes::new().set_modified(modified))?;
        }

        let initial = collector(Tool::Codex, temp.path())
            .scan()?
            .expect("initial deduplication");
        assert_eq!(initial.records[0].workspace_key, "/first");
        let mut warm = collector(Tool::Codex, temp.path());
        warm.restore(ScanCheckpoint {
            identity: initial.checkpoint.identity,
            files: initial.checkpoint.changed,
        })?;
        fs::remove_file(active)?;
        let batch = warm.scan()?.expect("first response copy removed");
        assert_eq!(batch.records.len(), 1);
        assert_eq!(batch.records[0].workspace_key, "/second");
        assert_eq!(batch.checkpoint.removed.len(), 1);
        assert_eq!(batch.checkpoint.changed.len(), 0);
        Ok(())
    }
}
