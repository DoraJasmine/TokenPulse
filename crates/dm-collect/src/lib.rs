//! Incremental local scans for the supported usage sources.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::Metadata;
use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher, Hash, Hasher};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use chrono::{DateTime, Local};
use dm_core::{
    FileAction, FileContribution, Record, RecordMetadata, SessionKey, SessionObservationRow,
    SourceDelta, SourceFileCheckpoint, TimingPatch, Tokens, Tool, ToolCheckpoint, ToolEvent,
    UsageRow, Workspace, local_day,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

mod antigravity;
mod claude;
mod codec;
mod codex;
mod cursor;
mod dsh;
pub mod dsh_quota;
mod identity;
mod kimi;
mod omp;
pub mod omp_quota;
mod source;
mod sqlite;
mod transcript;
mod zcode;
pub mod zcode_quota;

use source::{DirtyPath, DiscoveredFiles, KimiMetadataCache, ParseLog, PreparedParser};
pub use source::{Locations, SOURCES, Source, SourceUnavailable};
use transcript::{Format, Log};

// Bump when a parser or checkpoint format changes stored contributions.
const PARSER_VERSION: u32 = 13;
const RACY_WINDOW: Duration = Duration::from_secs(2);
const DISCOVERY_SHARDS: u64 = 32;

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
    #[serde(default)]
    session: Option<SessionObservation>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    catalog: BTreeMap<String, SessionObservation>,
    #[serde(skip)]
    record_base_seq: usize,
    #[serde(skip)]
    timing_patches: Vec<TimingPatch>,
}

impl ParsedFile {
    fn next_record_seq(&self) -> usize {
        self.record_base_seq + self.records.len()
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct SessionObservation {
    #[serde(default)]
    relation: dm_core::SessionRelation,
    id: String,
    workspace_scope: Option<String>,
    workspace: Workspace,
    title: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
    archived: bool,
    // Earlier requests may predate a trusted transcript identity.
    first_linkable: usize,
    from_state: bool,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
enum ParserState {
    #[default]
    Stateless,
    Codex(codex::State),
    Claude(claude::State),
    Dsh(dsh::State),
    Kimi(kimi::State),
    Omp(omp::State),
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

    fn mtime_ns(&self) -> i64 {
        self.modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| {
                i64::try_from(duration.as_nanos()).unwrap_or(i64::MAX)
            })
    }

    fn is_racy(&self) -> bool {
        self.modified
            .elapsed()
            .map_or(true, |elapsed| elapsed < RACY_WINDOW)
    }
}

fn deps_hash(dependencies: &[Option<FileStamp>]) -> Vec<u8> {
    if dependencies.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(dependencies.len() * 17);
    for dep in dependencies {
        match dep {
            None => out.push(0),
            Some(stamp) => {
                out.push(1);
                out.extend_from_slice(&stamp.mtime_ns().to_le_bytes());
                out.extend_from_slice(&stamp.size.to_le_bytes());
            }
        }
    }
    out
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct CursorPayload {
    cursor: Option<transcript::Cursor>,
    session: Option<SessionObservation>,
    #[serde(default)]
    content_hash: u64,
}

#[derive(Clone, PartialEq)]
enum SlotPayload {
    Stored(Vec<u8>),
    Parsed(Box<CursorPayload>),
}

/// Lightweight per-file state held in memory (no historical records or events).
#[derive(PartialEq)]
struct FileSlot {
    priority: usize,
    mtime_ns: i64,
    size: u64,
    deps_hash: Vec<u8>,
    format: u8,
    record_count: u64,
    payload: SlotPayload,
}

impl FileSlot {
    fn payload(&self) -> Result<std::borrow::Cow<'_, CursorPayload>> {
        match &self.payload {
            SlotPayload::Stored(blob) => Ok(std::borrow::Cow::Owned(codec::decode(blob)?)),
            SlotPayload::Parsed(payload) => Ok(std::borrow::Cow::Borrowed(payload)),
        }
    }

    fn matches_stamp(&self, stamp: &Stamp, deps: &[u8]) -> bool {
        self.priority == stamp.priority
            && self.mtime_ns == stamp.file.mtime_ns()
            && self.size == stamp.file.size
            && self.deps_hash == deps
    }

    fn encode_checkpoint(&self, path: Vec<u8>) -> Result<SourceFileCheckpoint> {
        let cursor_blob = match &self.payload {
            SlotPayload::Stored(blob) => Some(blob.clone()),
            SlotPayload::Parsed(payload) => Some(codec::encode(payload)?),
        };
        Ok(SourceFileCheckpoint {
            path,
            priority: self.priority,
            mtime_ns: self.mtime_ns,
            size: self.size,
            deps_hash: self.deps_hash.clone(),
            format: self.format,
            record_count: self.record_count,
            cursor_blob,
        })
    }
}

struct TranscriptOutcome {
    parsed: ParsedFile,
    cursor: Option<transcript::Cursor>,
    format_code: u8,
    is_append: bool,
}
struct PendingCommit {
    config_hash: Vec<u8>,
    reset: bool,
    upserts: Vec<(Vec<u8>, FileSlot)>,
    removes: Vec<Vec<u8>>,
    next_shard: Option<u64>,
}

/// Track lightweight per-file checkpoints and emit incremental [`SourceDelta`] updates.
pub struct Collector {
    source: &'static Source,
    locations: Locations,
    slots: HashMap<Vec<u8>, FileSlot>,
    config_hash: Option<Vec<u8>>,
    pending: Option<PendingCommit>,
    discovery_shard: u64,
    cached_scopes: Option<Vec<Option<Vec<u8>>>>,
    kimi_cache: Option<KimiMetadataCache>,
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
            slots: HashMap::new(),
            config_hash: None,
            pending: None,
            discovery_shard: 0,
            cached_scopes: None,
            kimi_cache: None,
        }
    }

    /// Directories monitored by the filesystem watcher for this collector.
    #[must_use]
    pub fn watch_roots(&self) -> Vec<PathBuf> {
        self.source.watch_roots(&self.locations)
    }

    /// Restore lightweight per-file checkpoints previously persisted in SQLite.
    ///
    /// # Errors
    ///
    /// Returns an error for incompatible parser versions. Individual payloads
    /// are decoded on demand and rebuilt from the log if invalid.
    pub fn restore_checkpoint(&mut self, checkpoint: ToolCheckpoint) -> Result<()> {
        if checkpoint.parser_version != PARSER_VERSION {
            anyhow::bail!(
                "checkpoint parser version {} does not match {}",
                checkpoint.parser_version,
                PARSER_VERSION
            );
        }
        let mut slots = HashMap::with_capacity(checkpoint.files.len());
        for file in checkpoint.files {
            slots.insert(
                file.path,
                FileSlot {
                    priority: file.priority,
                    mtime_ns: file.mtime_ns,
                    size: file.size,
                    deps_hash: file.deps_hash,
                    format: file.format,
                    record_count: file.record_count,
                    payload: file
                        .cursor_blob
                        .map_or_else(|| SlotPayload::Parsed(Box::default()), SlotPayload::Stored),
                },
            );
        }
        self.slots = slots;
        self.config_hash = Some(checkpoint.config_hash);
        self.pending = None;
        Ok(())
    }

    /// Commit the pending memory checkpoint after SQLite has durably applied the delta.
    pub fn commit(&mut self) {
        let Some(pending) = self.pending.take() else {
            return;
        };
        if pending.reset {
            self.slots.clear();
        }
        for key in pending.removes {
            self.slots.remove(&key);
        }
        for (key, slot) in pending.upserts {
            self.slots.insert(key, slot);
        }
        self.config_hash = Some(pending.config_hash);
        if let Some(next_shard) = pending.next_shard {
            self.discovery_shard = next_shard;
        }
    }

    /// Perform a full discovery sweep and return an incremental delta when anything changed.
    ///
    /// # Errors
    ///
    /// Returns an error if the source is unavailable or a changed file cannot be read.
    pub fn scan_delta(&mut self) -> Result<Option<SourceDelta>> {
        let files = self.source.discover(&self.locations)?;
        self.scan_discovered_delta(files)
    }

    /// Incrementally scan only the reported dirty filesystem paths when safe,
    /// falling back to a full sweep on directory/config changes or before initial scan.
    ///
    /// # Errors
    ///
    /// Returns an error if a dirty source file cannot be read completely.
    pub fn scan_paths_delta(&mut self, dirty_paths: &[PathBuf]) -> Result<Option<SourceDelta>> {
        if dirty_paths.is_empty() {
            return Ok(None);
        }
        if self.config_hash.is_none() {
            return self.scan_delta();
        }
        let mut targets = BTreeMap::<PathBuf, usize>::new();
        for path in dirty_paths {
            match self.source.classify_dirty_path(&self.locations, path) {
                DirtyPath::Ignore => {}
                DirtyPath::RescanAll => return self.scan_delta(),
                DirtyPath::File(primary, priority) => {
                    targets
                        .entry(primary)
                        .and_modify(|existing| *existing = (*existing).min(priority))
                        .or_insert(priority);
                }
            }
        }
        if targets.is_empty() {
            return Ok(None);
        }
        let prepared = self.source.prepare(&self.locations, &mut self.kimi_cache)?;
        let scopes = self.resolve_scopes()?;
        let config_hash = self.compute_config_hash(&prepared.identity, &scopes)?;
        if self.config_hash.as_deref() != Some(config_hash.as_slice()) {
            return self.scan_delta();
        }

        let mut actions = Vec::new();
        let mut upserts = Vec::new();
        let mut removes = Vec::new();
        let defer_races = targets.len() > 1;
        for (path, priority) in targets {
            let key = path.as_os_str().as_encoded_bytes();
            let mut stamp = match self.source.stamp(&self.locations, &path, priority) {
                Ok(stamp) => stamp,
                Err(error)
                    if error
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(source::is_missing) =>
                {
                    if self.slots.contains_key(key) {
                        removes.push(key.to_vec());
                        actions.push(FileAction::Remove { path: key.to_vec() });
                    }
                    continue;
                }
                Err(error) => return Err(error),
            };
            let deps = deps_hash(&stamp.dependencies);
            let unchanged = self
                .slots
                .get(key)
                .is_some_and(|slot| slot.matches_stamp(&stamp, &deps))
                && !stamp.file.is_racy()
                && !stamp.dependencies.iter().flatten().any(FileStamp::is_racy);
            if unchanged {
                continue;
            }
            match self.refresh_file_with_retry(
                &prepared.parser,
                &path,
                key,
                &mut stamp,
                deps,
                &scopes,
                false,
                false,
            ) {
                Ok(Some((action, slot))) => {
                    actions.push(action);
                    upserts.push((key.to_vec(), slot));
                }
                Ok(None) => {}
                Err(error)
                    if defer_races
                        && error.to_string().contains("usage log changed during scan") => {}
                Err(error) => return Err(error),
            }
        }
        if actions.is_empty() {
            return Ok(None);
        }
        self.pending = Some(PendingCommit {
            config_hash: config_hash.clone(),
            reset: false,
            upserts,
            removes,
            next_shard: None,
        });
        Ok(Some(SourceDelta {
            tool: self.source.tool,
            parser_version: PARSER_VERSION,
            config_hash,
            order_by_mtime: self.source.order_by_mtime(),
            reset: false,
            actions,
        }))
    }

    /// Force full re-reads of specific runner-up paths returned by `SyncOutcome::rescan_paths`.
    ///
    /// # Errors
    ///
    /// Returns an error if a runner-up file cannot be read.
    pub fn force_rescan_paths_delta(&mut self, paths: &[PathBuf]) -> Result<Option<SourceDelta>> {
        if paths.is_empty() {
            return Ok(None);
        }
        let prepared = self.source.prepare(&self.locations, &mut self.kimi_cache)?;
        let scopes = self.resolve_scopes()?;
        let config_hash = self.compute_config_hash(&prepared.identity, &scopes)?;
        let mut actions = Vec::new();
        let mut upserts = Vec::new();
        let mut removes = Vec::new();
        for path in paths {
            let key = path.as_os_str().as_encoded_bytes();
            let priority = self.slots.get(key).map_or(0, |slot| slot.priority);
            let mut stamp = match self.source.stamp(&self.locations, path, priority) {
                Ok(stamp) => stamp,
                Err(error)
                    if error
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(source::is_missing) =>
                {
                    if self.slots.contains_key(key) {
                        removes.push(key.to_vec());
                        actions.push(FileAction::Remove { path: key.to_vec() });
                    }
                    continue;
                }
                Err(error) => return Err(error),
            };
            let deps = deps_hash(&stamp.dependencies);
            if let Some((action, slot)) = self.refresh_file_with_retry(
                &prepared.parser,
                path,
                key,
                &mut stamp,
                deps,
                &scopes,
                false,
                true,
            )? {
                actions.push(action);
                upserts.push((key.to_vec(), slot));
            }
        }
        if actions.is_empty() {
            return Ok(None);
        }
        self.pending = Some(PendingCommit {
            config_hash: config_hash.clone(),
            reset: false,
            upserts,
            removes,
            next_shard: None,
        });
        Ok(Some(SourceDelta {
            tool: self.source.tool,
            parser_version: PARSER_VERSION,
            config_hash,
            order_by_mtime: self.source.order_by_mtime(),
            reset: false,
            actions,
        }))
    }

    fn resolve_scopes(&mut self) -> Result<Vec<Option<Vec<u8>>>> {
        if self.source.tool == Tool::Cursor {
            return Ok(Vec::new());
        }
        if let Some(scopes) = &mut self.cached_scopes {
            if scopes.iter().any(Option::is_none) {
                for (slot, path) in scopes.iter_mut().zip(&self.locations.homes) {
                    if slot.is_none() {
                        *slot = canonical_scope(path)?;
                    }
                }
            }
            return Ok(scopes.clone());
        }
        let scopes = session_scopes(&self.locations)?;
        self.cached_scopes = Some(scopes.clone());
        Ok(scopes)
    }

    fn compute_config_hash(
        &self,
        prepared_identity: &[u8],
        scopes: &[Option<Vec<u8>>],
    ) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec(&(
            PARSER_VERSION,
            self.locations.identity(),
            Local::now().offset().local_minus_utc(),
            if scopes.is_empty() {
                prepared_identity.to_vec()
            } else {
                serde_json::to_vec(&(prepared_identity, scopes))?
            },
            &self.locations.device_ids,
        ))?)
    }

    fn scan_discovered_delta(&mut self, mut files: DiscoveredFiles) -> Result<Option<SourceDelta>> {
        let prepared = self.source.prepare(&self.locations, &mut self.kimi_cache)?;
        let scopes = self.resolve_scopes()?;
        let config_hash = self.compute_config_hash(&prepared.identity, &scopes)?;
        let reset = self.config_hash.as_deref() != Some(config_hash.as_slice());

        let mut actions = Vec::new();
        let mut upserts = Vec::new();
        let mut removes = Vec::new();

        let defer_races = files.len() > 1;
        let mut matched = 0;
        let mut refresh = |path: &Path, file: &mut source::DiscoveredFile| -> Result<()> {
            let key = path.as_os_str().as_encoded_bytes();
            let slot = if reset { None } else { self.slots.get(key) };
            matched += usize::from(slot.is_some());
            if let Some((action, slot)) = self.refresh_discovered_file(
                &prepared.parser,
                path,
                file,
                slot,
                &scopes,
                reset,
                defer_races,
            )? {
                actions.push(action);
                upserts.push((key.to_vec(), slot));
            }
            Ok(())
        };

        if reset {
            let mut ordered: Vec<_> = files.into_iter().collect();
            let order_by_mtime = self.source.order_by_mtime();
            ordered.sort_unstable_by(|(left_path, left), (right_path, right)| {
                left.stamp
                    .priority
                    .cmp(&right.stamp.priority)
                    .then_with(|| {
                        if order_by_mtime {
                            left.stamp.file.modified.cmp(&right.stamp.file.modified)
                        } else {
                            std::cmp::Ordering::Equal
                        }
                    })
                    .then_with(|| left_path.cmp(right_path))
            });
            for (path, mut file) in ordered {
                refresh(&path, &mut file)?;
            }
        } else {
            for (path, file) in &mut files {
                refresh(path, file)?;
            }
            // Discovery keys are unique. Count actual checkpoint hits (not directory
            // size) so a simultaneous removal and addition cannot mask a deletion.
            if matched != self.slots.len() {
                let live_keys: HashSet<&[u8]> = files
                    .keys()
                    .map(|path| path.as_os_str().as_encoded_bytes())
                    .collect();
                for existing_key in self.slots.keys() {
                    if !live_keys.contains(existing_key.as_slice()) {
                        removes.push(existing_key.clone());
                        actions.push(FileAction::Remove {
                            path: existing_key.clone(),
                        });
                    }
                }
                // Release old contributions before applying replacements.
                actions.rotate_right(removes.len());
            }
        }

        let next_shard = (self.discovery_shard + 1) % DISCOVERY_SHARDS;
        if !reset && actions.is_empty() {
            self.discovery_shard = next_shard;
            return Ok(None);
        }

        self.pending = Some(PendingCommit {
            config_hash: config_hash.clone(),
            reset,
            upserts,
            removes,
            next_shard: Some(next_shard),
        });
        Ok(Some(SourceDelta {
            tool: self.source.tool,
            parser_version: PARSER_VERSION,
            config_hash,
            order_by_mtime: self.source.order_by_mtime(),
            reset,
            actions,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn refresh_discovered_file(
        &self,
        parser: &PreparedParser,
        path: &Path,
        file: &mut source::DiscoveredFile,
        slot: Option<&FileSlot>,
        scopes: &[Option<Vec<u8>>],
        reset: bool,
        defer_races: bool,
    ) -> Result<Option<(FileAction, FileSlot)>> {
        let key = path.as_os_str().as_encoded_bytes();
        if reset && file.from_listing {
            file.stamp = self
                .source
                .stamp(&self.locations, path, file.stamp.priority)?;
        }
        let deps = deps_hash(&file.stamp.dependencies);
        if !reset {
            let unchanged = |stamp: &Stamp, deps: &[u8]| {
                slot.is_some_and(|cached| cached.matches_stamp(stamp, deps))
                    && !stamp.file.is_racy()
                    && !stamp.dependencies.iter().flatten().any(FileStamp::is_racy)
            };
            if unchanged(&file.stamp, &deps)
                && (!file.from_listing || discovery_shard(key) != self.discovery_shard)
            {
                return Ok(None);
            }
            if file.from_listing {
                file.stamp.file = FileStamp::from_metadata(&path.metadata()?)?;
                if unchanged(&file.stamp, &deps) {
                    return Ok(None);
                }
            }
        }
        match self.refresh_file_with_retry(
            parser,
            path,
            key,
            &mut file.stamp,
            deps,
            scopes,
            reset,
            reset,
        ) {
            Ok(result) => Ok(result),
            Err(error)
                if defer_races && error.to_string().contains("usage log changed during scan") =>
            {
                // Skip a single actively-written file so the rest of the batch commits;
                // the next sweep or watcher event will pick it up once writes settle.
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn refresh_file_with_retry(
        &self,
        parser: &PreparedParser,
        path: &Path,
        key: &[u8],
        stamp: &mut Stamp,
        mut deps: Vec<u8>,
        scopes: &[Option<Vec<u8>>],
        reset: bool,
        force_replace: bool,
    ) -> Result<Option<(FileAction, FileSlot)>> {
        for attempt in 0..3 {
            match self.refresh_file(parser, path, key, stamp, deps, scopes, reset, force_replace) {
                Ok(result) => return Ok(result),
                Err(error)
                    if attempt < 2
                        && error.to_string().contains("usage log changed during scan") =>
                {
                    *stamp = self.source.stamp(&self.locations, path, stamp.priority)?;
                    deps = deps_hash(&stamp.dependencies);
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!("loop always returns on final attempt")
    }

    #[allow(clippy::too_many_arguments)]
    fn refresh_file(
        &self,
        parser: &PreparedParser,
        path: &Path,
        key: &[u8],
        stamp: &Stamp,
        deps: Vec<u8>,
        scopes: &[Option<Vec<u8>>],
        reset: bool,
        force_replace: bool,
    ) -> Result<Option<(FileAction, FileSlot)>> {
        // Only changed files need parser state. A corrupt payload forces a full replay.
        let cached = self.slots.get(key).filter(|_| !reset && !force_replace);
        let payload = cached.and_then(|slot| slot.payload().ok());
        let previous = cached.zip(payload.as_deref());
        let parsed_result = match parser {
            PreparedParser::Snapshot(parse) => Some(TranscriptOutcome {
                parsed: parse(path)?,
                cursor: None,
                format_code: 4_u8,
                is_append: false,
            }),
            PreparedParser::Transcript { parse, compressed } => {
                self.refresh_transcript(parse.as_ref(), *compressed, path, stamp, &deps, previous)?
            }
        };
        let Some(TranscriptOutcome {
            parsed,
            cursor,
            format_code,
            is_append,
        }) = parsed_result
        else {
            let (prev, _) = previous.expect("unchanged branch requires previous slot");
            return self.unchanged_file_action(path, key, stamp, deps, prev);
        };

        let after = self.source.stamp(&self.locations, path, stamp.priority)?;
        anyhow::ensure!(*stamp == after, "usage log changed during scan");

        let new_record_count = if is_append {
            previous
                .map_or(0, |(slot, _)| slot.record_count)
                .saturating_add(parsed.records.len() as u64)
        } else {
            parsed.records.len() as u64
        };
        let content_hash = if is_append {
            previous.map_or(0, |(_, prev)| prev.content_hash)
        } else {
            parsed_content_hash(&parsed)
        };
        let slot = FileSlot {
            priority: stamp.priority,
            mtime_ns: stamp.file.mtime_ns(),
            size: stamp.file.size,
            deps_hash: deps,
            format: format_code,
            record_count: new_record_count,
            payload: SlotPayload::Parsed(Box::new(CursorPayload {
                content_hash,
                cursor,
                session: parsed.session.clone(),
            })),
        };

        if let Some((old_slot, prev)) = previous {
            let content_unchanged = if is_append {
                parsed.records.is_empty()
                    && parsed.events.is_empty()
                    && parsed.timing_patches.is_empty()
                    && parsed.session == prev.session
            } else {
                content_hash == prev.content_hash
                    && slot.record_count == old_slot.record_count
                    && parsed.session == prev.session
            };
            if content_unchanged {
                if old_slot.matches_stamp(stamp, &slot.deps_hash)
                    && old_slot.format == slot.format
                    && slot.payload()?.as_ref() == prev
                {
                    return Ok(None);
                }
                let cp = slot.encode_checkpoint(key.to_vec())?;
                return Ok(Some((FileAction::TouchStamp(cp), slot)));
            }
        }

        let root = scopes.get(stamp.priority).and_then(Option::as_deref);
        let contrib = self.build_contribution(
            path,
            key,
            root,
            parsed,
            slot.encode_checkpoint(key.to_vec())?,
        );
        let action = if is_append {
            FileAction::Append(contrib)
        } else {
            FileAction::Replace(contrib)
        };
        Ok(Some((action, slot)))
    }

    fn refresh_transcript(
        &self,
        parse: &ParseLog,
        compressed: Format,
        path: &Path,
        stamp: &Stamp,
        deps: &[u8],
        previous: Option<(&FileSlot, &CursorPayload)>,
    ) -> Result<Option<TranscriptOutcome>> {
        let format = if path
            .extension()
            .is_some_and(|ext| ext == "zst" || ext == "zstd")
        {
            compressed
        } else if path.extension().is_some_and(|ext| ext == "json") {
            Format::JsonSnapshot
        } else {
            Format::Jsonl
        };
        let mut log = Log::open(path, format)?;
        let parse_path = if self.source.tool == Tool::Codex {
            path.strip_prefix(&self.locations.homes[stamp.priority])?
        } else {
            path
        };
        if let Some((slot, prev)) = previous
            && slot.deps_hash == deps
            && let Some(prev_cursor) = &prev.cursor
        {
            if log.matches_unchanged(prev_cursor, slot.size)? {
                return Ok(None);
            }
            if log.can_resume(prev_cursor, slot.size)? {
                let mut parsed = ParsedFile {
                    record_base_seq: usize::try_from(slot.record_count).unwrap_or(usize::MAX),
                    session: prev.session.clone(),
                    ..ParsedFile::default()
                };
                let new_cursor = log.parse(Some(prev_cursor.clone()), |reader, state| {
                    parse(reader, parse_path, &mut parsed, state)
                })?;
                let session_invalidated = prev.session.as_ref().is_some_and(|old| {
                    parsed.session.as_ref().is_none_or(|new| {
                        new.id != old.id || new.first_linkable != old.first_linkable
                    })
                });
                if !session_invalidated {
                    return Ok(Some(TranscriptOutcome {
                        parsed,
                        cursor: new_cursor,
                        format_code: format.code(),
                        is_append: true,
                    }));
                }
                log = Log::open(path, format)?;
            }
        }
        let mut parsed = ParsedFile::default();
        let new_cursor = log.parse(None, |reader, state| {
            parse(reader, parse_path, &mut parsed, state)
        })?;
        Ok(Some(TranscriptOutcome {
            parsed,
            cursor: new_cursor,
            format_code: format.code(),
            is_append: false,
        }))
    }

    fn unchanged_file_action(
        &self,
        path: &Path,
        key: &[u8],
        stamp: &Stamp,
        deps: Vec<u8>,
        prev: &FileSlot,
    ) -> Result<Option<(FileAction, FileSlot)>> {
        let after = self.source.stamp(&self.locations, path, stamp.priority)?;
        anyhow::ensure!(*stamp == after, "usage log changed during scan");
        if prev.matches_stamp(stamp, &deps) {
            return Ok(None);
        }
        let slot = FileSlot {
            priority: stamp.priority,
            mtime_ns: stamp.file.mtime_ns(),
            size: stamp.file.size,
            deps_hash: deps,
            format: prev.format,
            record_count: prev.record_count,
            payload: prev.payload.clone(),
        };
        let cp = slot.encode_checkpoint(key.to_vec())?;
        Ok(Some((FileAction::TouchStamp(cp), slot)))
    }

    fn build_contribution(
        &self,
        path: &Path,
        key: &[u8],
        root: Option<&[u8]>,
        parsed: ParsedFile,
        checkpoint: SourceFileCheckpoint,
    ) -> FileContribution {
        let mut observations = Vec::new();
        let transcript = root.zip(parsed.session.as_ref()).map(|(root, metadata)| {
            let obs = to_observation_row(root, metadata);
            let session_key = Arc::new(obs.key.clone());
            observations.push(obs);
            (metadata.first_linkable, session_key)
        });
        let mut catalog = BTreeMap::<String, Arc<SessionKey>>::new();
        if let Some(root) = root {
            for (id, metadata) in &parsed.catalog {
                let obs = to_observation_row(root, metadata);
                let session_key = Arc::new(obs.key.clone());
                observations.push(obs);
                catalog.insert(id.clone(), session_key);
            }
        }

        let mut seen = HashSet::new();
        let mut rows = Vec::with_capacity(parsed.records.len());
        let base_seq = parsed.record_base_seq;
        let device = self.locations.device_for_path(path);
        for (offset, (signature, mut record)) in parsed.records.into_iter().enumerate() {
            let global_seq = base_seq + offset;
            let row_key = usage_key(key, global_seq, signature.as_ref(), &record);
            if signature.is_none() || seen.insert(row_key.clone()) {
                let session_key = record
                    .session
                    .as_deref()
                    .and_then(|id| {
                        catalog.get(id).or_else(|| {
                            let (start, key) = transcript.as_ref()?;
                            (global_seq >= *start && id == key.id).then_some(key)
                        })
                    })
                    .map(Arc::clone);
                if let Some(device) = device.clone() {
                    record.metadata.device = Some(device);
                }
                rows.push(UsageRow {
                    key: row_key,
                    record,
                    session_key,
                });
            }
        }

        FileContribution {
            checkpoint,
            rows,
            events: parsed.events,
            observations,
            timing_patches: parsed.timing_patches,
            is_account_cache: self.locations.account_cache.as_deref() == Some(path),
        }
    }
}

fn parsed_content_hash(parsed: &ParsedFile) -> u64 {
    let mut hasher = DefaultHasher::new();
    if let Ok(bytes) = serde_json::to_vec(parsed) {
        bytes.hash(&mut hasher);
    }
    hasher.finish()
}

fn to_observation_row(root: &[u8], metadata: &SessionObservation) -> SessionObservationRow {
    let mut scope = root.to_vec();
    if let Some(native_workspace) = &metadata.workspace_scope {
        scope.push(0);
        scope.extend_from_slice(native_workspace.as_bytes());
    }
    SessionObservationRow {
        key: SessionKey {
            scope,
            id: metadata.id.clone(),
        },
        workspace: metadata.workspace.clone(),
        title: metadata.title.clone(),
        created_at: metadata.created_at,
        updated_at: metadata.updated_at,
        archived: metadata.archived,
        from_state: metadata.from_state,
        relation: metadata.relation.clone(),
    }
}

fn discovery_shard(key: &[u8]) -> u64 {
    BuildHasherDefault::<DefaultHasher>::default().hash_one(key) % DISCOVERY_SHARDS
}

// Cache version changes must not change ledger identities. Keep the encoded
// namespaces disjoint, including unsigned rows from different files.
fn usage_key(path: &[u8], index: usize, signature: Option<&Signature>, record: &Record) -> Vec<u8> {
    match signature {
        Some(Signature::Codex(id) | Signature::Native(id)) => {
            let mut key = Vec::with_capacity(1 + id.len());
            key.push(if matches!(signature, Some(Signature::Codex(_))) {
                0
            } else {
                4
            });
            key.extend_from_slice(id.as_bytes());
            key
        }
        Some(Signature::Kimi(model, time, tokens)) => {
            let mut key = Vec::with_capacity(41 + model.len());
            key.push(1);
            for value in [
                *time,
                tokens.input_other,
                tokens.output,
                tokens.input_cache_read,
                tokens.input_cache_creation,
            ] {
                key.extend_from_slice(&value.to_le_bytes());
            }
            key.extend_from_slice(model.as_bytes());
            key
        }
        None => {
            if let (Tool::Zcode, Some(id)) = (record.tool, &record.native_id) {
                // ZCode's database-local rowid stays stable when newer rows
                // appear ahead of it in the source query's sort order.
                let mut key = Vec::with_capacity(2 + path.len() + id.len());
                key.push(2);
                key.extend_from_slice(path);
                key.push(0); // Filesystem paths cannot contain a NUL.
                key.extend_from_slice(id.as_bytes());
                return key;
            }
            let mut key = Vec::with_capacity(9 + path.len());
            key.push(3);
            key.extend_from_slice(&(index as u64).to_le_bytes());
            key.extend_from_slice(path);
            key
        }
    }
}

// Parse metadata-bearing lines only. Ignore malformed JSON and incomplete tails.
fn for_each_event(
    mut reader: impl BufRead,
    kinds: &[&str],
    mut f: impl FnMut(&Value),
) -> Result<()> {
    let mut line = Vec::new();
    while transcript::read_log_line(&mut reader, &mut line)? {
        let text = String::from_utf8_lossy(&line);
        if kinds.iter().any(|kind| text.contains(kind)) {
            if let Ok(event) = serde_json::from_str(&text) {
                f(&event);
            }
        }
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
    let Workspace { key, name } = Workspace::from_path(project);
    (key, name)
}

fn metadata_title(title: Option<&str>) -> Option<String> {
    let title = title?.trim();
    (!title.is_empty()).then(|| {
        title
            .chars()
            .filter(|ch| !ch.is_control())
            .take(512)
            .collect()
    })
}

fn canonical_scope(path: &Path) -> Result<Option<Vec<u8>>> {
    match path.canonicalize() {
        Ok(path) => Ok(Some(path.as_os_str().as_encoded_bytes().to_vec())),
        Err(error) if source::is_missing(&error) => Ok(None),
        Err(error) => {
            Err(error).with_context(|| format!("cannot resolve session source {}", path.display()))
        }
    }
}

fn session_scopes(locations: &Locations) -> Result<Vec<Option<Vec<u8>>>> {
    locations
        .homes
        .iter()
        .map(|path| canonical_scope(path))
        .collect()
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File, FileTimes, OpenOptions};
    use std::io::{Cursor, Write};
    use std::path::Path;
    use std::time::{Duration, SystemTime};

    use anyhow::Result;
    use dm_core::{FileAction, SourceDelta, Tool, ToolCheckpoint};
    use serde_json::json;

    use super::{
        Collector, DISCOVERY_SHARDS, FileStamp, SOURCES, Stamp, discovery_shard,
        source::DiscoveredFile,
    };

    fn collector(tool: Tool, path: &Path) -> Collector {
        let source = SOURCES
            .iter()
            .find(|source| source.tool == tool)
            .expect("registered tool");
        Collector::new(source, path.to_path_buf())
    }

    fn checkpoint_from(delta: &SourceDelta) -> ToolCheckpoint {
        let files = delta
            .actions
            .iter()
            .filter_map(|action| match action {
                FileAction::Append(c) | FileAction::Replace(c) => Some(c.checkpoint.clone()),
                FileAction::TouchStamp(cp) => Some(cp.clone()),
                FileAction::Remove { .. } => None,
            })
            .collect();
        ToolCheckpoint {
            parser_version: delta.parser_version,
            config_hash: delta.config_hash.clone(),
            files,
        }
    }

    #[test]
    fn codex_links_only_after_an_unambiguous_header() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sessions = temp.path().join("sessions");
        fs::create_dir(&sessions)?;
        let rollout = sessions.join("rollout.jsonl");
        let use_tokens = |id, session| {
            json!({
                "type": "token_usage_record",
                "payload": { "response_id": id, "session_id": session, "usage": { "input_tokens": 10 } }
            })
        };
        let header =
            |id| json!({ "type": "session_meta", "payload": { "id": id, "cwd": "/example" } });
        fs::write(
            &rollout,
            format!(
                "{}\n{}\n{}\n{}\n",
                use_tokens("before", "same"),
                header("same"),
                use_tokens("matching", "same"),
                json!({"type":"token_usage_record","payload":{"thread_id":"another","session_id":"same","usage":{"input_tokens":10}}})
            ),
        )?;
        let mut collector = collector(Tool::Codex, temp.path());
        let delta = collector.scan_delta()?.expect("first scan");
        let [FileAction::Replace(contrib)] = delta.actions.as_slice() else {
            panic!("expected single Replace contribution");
        };
        assert_eq!(contrib.observations[0].key.id, "same");
        assert_eq!(
            contrib
                .rows
                .iter()
                .filter_map(|row| row.session_key.as_ref())
                .count(),
            1
        );
        assert_eq!(contrib.rows[1].record.workspace_key, "/example");
        collector.commit();

        let mut append = OpenOptions::new().append(true).open(rollout)?;
        writeln!(append, "{}", header("conflict"))?;
        drop(append);
        let conflict = collector.scan_delta()?.expect("conflicting header");
        // Conflicting header must downgrade to a clean Replace dropping session links.
        let [FileAction::Replace(contrib)] = conflict.actions.as_slice() else {
            panic!("expected Replace on conflicting header");
        };
        assert_eq!(contrib.observations, []);
        assert_eq!(contrib.rows.len(), 3);
        assert!(contrib.rows.iter().all(|row| row.session_key.is_none()));
        Ok(())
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
        let delta = collector
            .scan_delta()?
            .expect("first scan produces a delta");
        let [FileAction::Replace(contrib)] = delta.actions.as_slice() else {
            panic!("expected Replace");
        };
        assert_eq!(contrib.rows.len(), 2);
        collector.commit();
        assert!(collector.scan_delta()?.is_none());
        Ok(())
    }

    #[test]
    fn kimi_effort_survives_append_restart_and_config_only_checkpoint() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let session = temp
            .path()
            .join("sessions/wd_demo/session_01234567/agents/main");
        fs::create_dir_all(&session)?;
        let wire = session.join("wire.jsonl");
        let turn = |time| {
            json!({
                "type": "usage.record", "agentId": "A", "usageScope": "turn", "time": time,
                "model": "kimi-k3", "usage": { "inputOther": 100, "output": 5 }
            })
        };
        let bind = json!({"type":"profile.bind", "agentId":"A", "thinkingEffort":"High"});
        fs::write(&wire, format!("{bind}\n{}\n", turn(1)))?;
        let mut scanner = collector(Tool::KimiCode, temp.path());
        let first = scanner.scan_delta()?.expect("initial scan");
        let [FileAction::Replace(c)] = first.actions.as_slice() else {
            panic!("expected initial contribution");
        };
        assert_eq!(c.rows.len(), 1);
        assert_eq!(
            c.rows[0].record.metadata.reasoning_effort.as_deref(),
            Some("high")
        );
        scanner.commit();

        let append_turn =
            |scanner: &mut Collector, time, expected: &str| -> Result<ToolCheckpoint> {
                writeln!(
                    OpenOptions::new().append(true).open(&wire)?,
                    "{}",
                    turn(time)
                )?;
                let delta = scanner.scan_delta()?.expect("usage append");
                let [FileAction::Append(c)] = delta.actions.as_slice() else {
                    panic!("expected incremental usage without rebuilding the log");
                };
                let [row] = c.rows.as_slice() else {
                    panic!("expected only the new turn");
                };
                assert_eq!(row.record.time, time);
                assert_eq!(
                    row.record.metadata.reasoning_effort.as_deref(),
                    Some(expected)
                );
                scanner.commit();
                Ok(checkpoint_from(&delta))
            };
        let checkpoint = append_turn(&mut scanner, 2, "high")?;
        let mut restarted = collector(Tool::KimiCode, temp.path());
        restarted.restore_checkpoint(checkpoint)?;
        append_turn(&mut restarted, 3, "high")?;

        let update = json!({"type":"config.update", "agentId":"A", "thinkingEffort":"max"});
        writeln!(OpenOptions::new().append(true).open(&wire)?, "{update}")?;
        let delta = restarted.scan_delta()?.expect("config-only append");
        let [FileAction::TouchStamp(cp)] = delta.actions.as_slice() else {
            panic!("config-only update should only advance the checkpoint");
        };
        assert_eq!(cp.record_count, 3);
        restarted.commit();

        let mut restored = collector(Tool::KimiCode, temp.path());
        restored.restore_checkpoint(checkpoint_from(&delta))?;
        append_turn(&mut restored, 4, "max")?;
        Ok(())
    }

    #[test]
    fn kimi_old_checkpoint_waits_for_source_before_rebuilding() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut scanner = collector(Tool::KimiCode, temp.path());
        let old = ToolCheckpoint {
            parser_version: 9,
            ..ToolCheckpoint::default()
        };
        assert!(scanner.restore_checkpoint(old).is_err());
        let error = scanner
            .scan_delta()
            .expect_err("missing sessions directory");
        assert!(error.is::<super::SourceUnavailable>());

        let session = temp.path().join("sessions/wd_demo/session_01234567");
        fs::create_dir_all(&session)?;
        fs::write(
            session.join("wire.jsonl"),
            r#"{"type":"profile.bind","thinkingEffort":"high"}
{"type":"usage.record","time":1,"model":"kimi-k3","usage":{"inputOther":100}}
{"type":"usage.record","time":1,"model":"kimi-k3","usage":{"inputOther":100},"thinkingEffort":"low"}
{"type":"usage.record","usageScope":"session","time":2,"usage":{"inputOther":100}}
{"type":"context.append_loop_event","time":3,"event":{"type":"tool.call","name":"Read"}}
"#,
        )?;
        let delta = scanner.scan_delta()?.expect("full rebuild");
        assert!(delta.reset);
        assert_eq!(delta.parser_version, super::PARSER_VERSION);
        let [FileAction::Replace(c)] = delta.actions.as_slice() else {
            panic!("expected rebuilt contribution");
        };
        let [row] = c.rows.as_slice() else {
            panic!("duplicate signatures and session totals must not add requests");
        };
        assert_eq!(
            row.record.metadata.reasoning_effort.as_deref(),
            Some("high")
        );
        assert_eq!(row.record.requests, 1);
        assert_eq!(row.record.tokens.input_other, 100);
        assert_eq!(c.events.len(), 1);
        assert_eq!(c.events[0].name, "Read");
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
        let first = collector.scan_delta()?.expect("first scan");
        let [FileAction::Replace(c)] = first.actions.as_slice() else {
            panic!("expected Replace");
        };
        assert_eq!(c.rows.len(), 2);
        collector.commit();

        fs::write(&wire, format!("{}\n", line(1)))?;
        let trunc = collector.scan_delta()?.expect("file truncated");
        let [FileAction::Replace(c)] = trunc.actions.as_slice() else {
            panic!("expected Replace on truncation");
        };
        assert_eq!(c.rows.len(), 1);
        collector.commit();

        fs::remove_file(wire)?;
        let removed = collector.scan_delta()?.expect("file removed");
        assert!(matches!(
            removed.actions.as_slice(),
            [FileAction::Remove { .. }]
        ));
        Ok(())
    }

    #[test]
    fn incomplete_discovery_keeps_checkpoints_until_a_successful_scan() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sessions = temp.path().join("sessions");
        fs::create_dir(&sessions)?;
        let log = sessions.join("a.jsonl");
        fs::write(&log, b"{}\n")?;
        let mut collector = collector(Tool::Codex, temp.path());
        collector.scan_delta()?.expect("first scan");
        collector.commit();
        let other = temp.path().join("archived_sessions");
        fs::write(&other, b"not a directory")?;
        fs::remove_file(log)?;
        assert!(collector.scan_delta().is_err());
        assert_eq!(collector.slots.len(), 1);
        fs::remove_file(other)?;
        let delta = collector.scan_delta()?.expect("confirmed removal");
        assert!(matches!(
            delta.actions.as_slice(),
            [FileAction::Remove { .. }]
        ));
        Ok(())
    }

    #[test]
    fn warm_scan_emits_only_appended_rows_and_retries_uncommitted_changes() -> Result<()> {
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
        let initial = cold.scan_delta()?.expect("initial scan");
        assert_eq!(initial.actions.len(), 2);
        let mut warm = collector(Tool::Codex, temp.path());
        let mut checkpoint = checkpoint_from(&initial);
        // Unchanged logs must never need their historical payload decoded.
        let untouched = checkpoint
            .files
            .iter_mut()
            .find(|file| file.path == second.as_os_str().as_encoded_bytes())
            .expect("second log");
        untouched.cursor_blob = Some(vec![0]);
        warm.restore_checkpoint(checkpoint)?;
        assert!(warm.scan_delta()?.is_none());

        OpenOptions::new()
            .append(true)
            .open(&first)?
            .write_all(codex_line("third").as_bytes())?;
        let delta = warm.scan_delta()?.expect("changed log");
        assert!(!delta.reset);
        let [FileAction::Append(contrib)] = delta.actions.as_slice() else {
            panic!("expected single Append action");
        };
        // Only the 1 newly appended row is emitted (O(N_new)), not the full history!
        assert_eq!(contrib.rows.len(), 1);
        assert_eq!(contrib.rows[0].record.native_id.as_deref(), Some("third"));
        // Leaving the delta uncommitted simulates a failed SQLite commit.
        let retry = warm.scan_delta()?.expect("retry after failed commit");
        let [FileAction::Append(retry_contrib)] = retry.actions.as_slice() else {
            panic!("expected Append on retry");
        };
        assert_eq!(retry_contrib.rows.len(), 1);
        warm.commit();
        assert!(warm.scan_delta()?.is_none());
        Ok(())
    }

    #[test]
    fn warm_scan_removes_a_replaced_path_even_when_file_count_is_unchanged() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sessions = temp.path().join("sessions");
        fs::create_dir(&sessions)?;
        let old = sessions.join("old.jsonl");
        let new = sessions.join("new.jsonl");
        fs::write(
            &old,
            concat!(
                r#"{"type":"token_usage_record","timestamp":"2026-12-01T00:00:00Z","#,
                r#""payload":{"response_id":"moved","usage":{"input_tokens":100}}}"#,
                "\n"
            ),
        )?;
        let mut collector = collector(Tool::Codex, temp.path());
        collector.scan_delta()?.expect("initial scan");
        collector.commit();

        fs::rename(&old, &new)?;
        let delta = collector.scan_delta()?.expect("moved log");
        let [
            FileAction::Remove { path },
            FileAction::Replace(replacement),
        ] = delta.actions.as_slice()
        else {
            panic!("old path must be removed before applying the new contribution");
        };
        assert_eq!(path.as_slice(), old.as_os_str().as_encoded_bytes());
        assert_eq!(
            replacement.checkpoint.path,
            new.as_os_str().as_encoded_bytes()
        );
        assert_eq!(
            replacement.rows[0].record.native_id.as_deref(),
            Some("moved")
        );
        collector.commit();
        assert!(collector.scan_delta()?.is_none());
        Ok(())
    }

    #[test]
    fn scans_reconcile_stale_directory_metadata() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sessions = temp.path().join("sessions");
        fs::create_dir(&sessions)?;
        let stable = SystemTime::now() - Duration::from_secs(30);
        let mut inputs = Vec::new();
        let line = |id: u64| {
            json!({
                "type": "token_usage_record",
                "timestamp": "2026-12-01T00:00:00Z",
                "payload": { "response_id": id.to_string(), "usage": { "input_tokens": 100 } }
            })
        };
        for shard in 0..DISCOVERY_SHARDS {
            let path = (0..1024)
                .map(|i| sessions.join(format!("{i}.jsonl")))
                .find(|path| discovery_shard(path.as_os_str().as_encoded_bytes()) == shard)
                .expect("file name in shard");
            fs::write(&path, format!("{}\n", line(shard)))?;
            File::options()
                .write(true)
                .open(&path)?
                .set_times(FileTimes::new().set_modified(stable))?;
            let listed = path.metadata()?;
            inputs.push((path, listed));
        }
        let mut collector = collector(Tool::Codex, temp.path());
        collector.scan_delta()?.expect("initial scan");
        collector.commit();
        for ((path, _), id) in inputs.iter().zip(DISCOVERY_SHARDS..) {
            writeln!(OpenOptions::new().append(true).open(path)?, "{}", line(id))?;
        }
        let mut reconciled = std::collections::BTreeSet::new();
        for _ in 0..DISCOVERY_SHARDS {
            let files = inputs
                .iter()
                .map(|(path, listed)| {
                    Ok((
                        path.clone(),
                        DiscoveredFile {
                            stamp: Stamp {
                                file: FileStamp::from_metadata(listed)?,
                                dependencies: Vec::new(),
                                priority: 0,
                            },
                            from_listing: true,
                        },
                    ))
                })
                .collect::<Result<_>>()?;
            if let Some(delta) = collector.scan_discovered_delta(files)? {
                for action in delta.actions {
                    if let FileAction::Append(c) | FileAction::Replace(c) = action {
                        reconciled.insert(c.checkpoint.path);
                    }
                }
                collector.commit();
            }
        }
        assert_eq!(
            reconciled,
            inputs
                .iter()
                .map(|(path, _)| path.as_os_str().as_encoded_bytes().to_vec())
                .collect()
        );
        Ok(())
    }

    #[test]
    fn dsh_resume_waits_for_a_complete_frame_and_line_after_restart() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path().join("sessions/project/session");
        fs::create_dir_all(&dir)?;
        let log = dir.join("session.jsonl.zstd");
        let start = concat!(
            "{\"type\":\"session\",\"id\":\"session\",\"cwd\":\"/work/demo\"}\n",
            "{\"type\":\"step/start\",\"time\":\"2026-12-01T00:00:00Z\",\"data\":{\"turn\":1,\"step\":1}}\n",
        );
        let message = concat!(
            "{\"type\":\"assistant/message\",\"time\":\"2026-12-01T00:00:01Z\",",
            "\"data\":{\"turn\":1,\"step\":1,\"message\":{\"id\":\"response\"},\"usage\":{\"outputTokens\":12}}}\n",
        );
        let (head, tail) = message.as_bytes().split_at(80);
        let last_frame = zstd::stream::encode_all(tail, 0)?;
        let (partial_frame, rest) = last_frame.split_at(last_frame.len() - 2);
        let mut file = File::create(&log)?;
        zstd::stream::copy_encode(start.as_bytes(), &mut file, 0)?;
        zstd::stream::copy_encode(head, &mut file, 0)?;
        file.write_all(partial_frame)?;
        drop(file);

        let initial = collector(Tool::Dsh, temp.path())
            .scan_delta()?
            .expect("initial scan");
        let [FileAction::Replace(c)] = initial.actions.as_slice() else {
            panic!("expected Replace");
        };
        assert_eq!(c.rows, Vec::<dm_core::UsageRow>::new());

        let mut warm = collector(Tool::Dsh, temp.path());
        warm.restore_checkpoint(checkpoint_from(&initial))?;
        OpenOptions::new()
            .append(true)
            .open(&log)?
            .write_all(rest)?;
        let append_delta = warm.scan_delta()?.expect("append delta");
        let [FileAction::Append(append_contrib)] = append_delta.actions.as_slice() else {
            panic!("expected Append");
        };
        let cold_delta = collector(Tool::Dsh, temp.path())
            .scan_delta()?
            .expect("cold delta");
        let [FileAction::Replace(cold_contrib)] = cold_delta.actions.as_slice() else {
            panic!("expected Replace");
        };
        assert_eq!(append_contrib.rows, cold_contrib.rows);
        let [row] = append_contrib.rows.as_slice() else {
            panic!("expected one completed request")
        };
        let record = &row.record;
        assert_eq!(record.workspace_key, "/work/demo");
        assert_eq!(record.metadata.latency_ms, Some(1000));
        assert_eq!(record.native_id.as_deref(), Some("response"));
        Ok(())
    }

    #[test]
    fn claude_incremental_append_emits_timing_patches_for_committed_records() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let project = temp.path().join("projects/demo");
        fs::create_dir_all(&project)?;
        let log = project.join("session.jsonl");
        let initial = concat!(
            r#"{"type":"attachment","uuid":"file","parentUuid":"user"}"#,
            "\n",
            r#"{"type":"api-request","id":"send","timestamp":"2026-09-01T12:00:00.100Z"}"#,
            "\n",
            r#"{"type":"assistant","parentUuid":"file","requestRef":"send","requestId":"req","apiBlockIndex":0,"timestamp":"2026-09-01T12:00:00.600Z","thinkingDurationMs":300,"message":{"id":"msg","content":[{"type":"thinking"}]}}"#,
            "\n",
            r#"{"type":"assistant","requestId":"req","apiBlockIndex":1,"timestamp":"2026-09-01T12:00:00.650Z","message":{"id":"msg","stop_reason":"end_turn","usage":{"output_tokens":2}}}"#,
            "\n",
        );
        fs::write(&log, initial)?;

        let mut collector = collector(Tool::ClaudeCode, temp.path());
        let first = collector.scan_delta()?.expect("first scan");
        let [FileAction::Replace(c)] = first.actions.as_slice() else {
            panic!("expected Replace");
        };
        assert_eq!(c.rows[0].record.metadata.latency_ms, Some(550));
        let original_key = c.rows[0].key.clone();
        collector.commit();

        OpenOptions::new().append(true).open(&log)?.write_all(
            concat!(
                r#"{"type":"assistant","apiBlockIndex":2,"timestamp":"2026-09-01T12:00:00.900Z","message":{"id":"msg"}}"#,
                "\n"
            )
            .as_bytes(),
        )?;
        let second = collector.scan_delta()?.expect("second scan");
        let [FileAction::Append(c)] = second.actions.as_slice() else {
            panic!("expected Append");
        };
        assert_eq!(c.rows, [] as [dm_core::UsageRow; 0]);
        assert_eq!(c.timing_patches.len(), 1);
        assert_eq!(c.timing_patches[0].record_key, original_key);
        assert_eq!(c.timing_patches[0].latency_ms, Some(800));
        Ok(())
    }
}
