use std::fs::{File, Metadata};
use std::hash::{DefaultHasher, Hasher};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use zstd::stream::read::Decoder;

use super::ParserState;

const SAMPLE_SIZE: usize = 1024;

#[derive(PartialEq, Serialize, Deserialize)]
pub(super) struct Cursor {
    offset: u64,
    file: FileIdentity,
    fingerprint: u64,
    pub state: ParserState,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct FileIdentity {
    created: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl FileIdentity {
    fn of(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        Self {
            created: metadata.created().ok(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Format {
    Jsonl,
    ZstdFrames,
    ZstdSnapshot,
    JsonSnapshot,
}

impl Format {
    pub(super) const fn code(self) -> u8 {
        match self {
            Self::Jsonl => 0,
            Self::ZstdFrames => 1,
            Self::ZstdSnapshot => 2,
            Self::JsonSnapshot => 3,
        }
    }
}

pub(super) struct Log {
    file: File,
    identity: FileIdentity,
    size: u64,
    format: Format,
}

impl Log {
    pub fn open(path: &Path, format: Format) -> io::Result<Self> {
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        Ok(Self {
            file,
            identity: FileIdentity::of(&metadata),
            size: metadata.len(),
            format,
        })
    }

    pub fn can_resume(&mut self, cursor: &Cursor, previous_size: u64) -> io::Result<bool> {
        Ok(matches!(self.format, Format::Jsonl | Format::ZstdFrames)
            && self.size > previous_size
            && cursor.offset <= previous_size
            && self.identity == cursor.file
            && fingerprint(&mut self.file, cursor.offset)? == cursor.fingerprint)
    }

    pub fn matches_unchanged(&mut self, cursor: &Cursor, previous_size: u64) -> io::Result<bool> {
        Ok(matches!(self.format, Format::Jsonl | Format::ZstdFrames)
            && self.size == previous_size
            && cursor.offset <= previous_size
            && self.identity == cursor.file
            && fingerprint(&mut self.file, cursor.offset)? == cursor.fingerprint)
    }

    pub fn parse(
        mut self,
        checkpoint: Option<Cursor>,
        mut parse: impl FnMut(&mut dyn BufRead, &mut ParserState) -> anyhow::Result<()>,
    ) -> anyhow::Result<Option<Cursor>> {
        let (start, mut state) = checkpoint.map_or_else(
            || (0, ParserState::default()),
            |checkpoint| (checkpoint.offset, checkpoint.state),
        );
        let end = match self.format {
            Format::Jsonl => {
                let end = complete_lines(&mut self.file, start, self.size)?;
                self.file.seek(SeekFrom::Start(start))?;
                let mut reader = BufReader::new((&mut self.file).take(end - start));
                parse(&mut reader, &mut state)?;
                end
            }
            Format::ZstdFrames => {
                self.file.seek(SeekFrom::Start(start))?;
                let file = BufReader::new(&mut self.file);
                parse_frames(file.take(self.size - start), start, |reader| {
                    parse(reader, &mut state)
                })?
            }
            Format::ZstdSnapshot => {
                let mut reader = BufReader::new(Decoder::new(self.file.take(self.size))?);
                parse(&mut reader, &mut state)?;
                return Ok(None);
            }
            Format::JsonSnapshot => {
                parse(&mut BufReader::new(self.file.take(self.size)), &mut state)?;
                return Ok(None);
            }
        };
        let fingerprint = fingerprint(&mut self.file, end)?;
        Ok(Some(Cursor {
            offset: end,
            file: self.identity,
            fingerprint,
            state,
        }))
    }
}

// A same-size edit, shrink or changed anchor triggers a full replay. For an
// append, sample the beginning, middle and the bytes just before the cursor.
// These bounded checks are not a full integrity check for arbitrary rewrites.
fn fingerprint(file: &mut File, end: u64) -> io::Result<u64> {
    let mut buffer = [0; SAMPLE_SIZE];
    let sample = SAMPLE_SIZE as u64;
    let last = end.saturating_sub(sample);
    let mut hasher = DefaultHasher::new();
    for (start, stop) in [
        (0, end.min(sample)),
        (last / 2, (last / 2 + sample).min(end)),
        (last, end),
    ] {
        if start == stop {
            continue;
        }
        let length = usize::try_from(stop - start).expect("at most one sample");
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut buffer[..length])?;
        hasher.write(&buffer[..length]);
        if stop == end && start == 0 {
            break;
        }
    }
    Ok(hasher.finish())
}

// Only scan backwards through new bytes. A valid JSON value without its
// newline may still be modified by the writer, so it is not committed yet.
fn complete_lines(file: &mut File, start: u64, mut end: u64) -> io::Result<u64> {
    let mut buffer = [0; 8192];
    while end > start {
        let from = end.saturating_sub(buffer.len() as u64).max(start);
        let length = usize::try_from(end - from).expect("bounded block");
        file.seek(SeekFrom::Start(from))?;
        file.read_exact(&mut buffer[..length])?;
        if let Some(last) = buffer[..length].iter().rposition(|byte| *byte == b'\n') {
            return Ok(from + last as u64 + 1);
        }
        end = from;
    }
    Ok(start)
}

fn parse_frames(
    mut reader: io::Take<impl BufRead>,
    start: u64,
    mut parse: impl FnMut(&mut dyn BufRead) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    let length = reader.limit();
    let mut decoded = Vec::new();
    let mut committed = start;
    while !reader.fill_buf()?.is_empty() {
        let mut frame = Decoder::with_buffer(&mut reader)?.single_frame();
        match frame.read_to_end(&mut decoded) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error.into()),
        }
        // A logical JSONL line can span frames. Do not advance across any
        // part of an unfinished line, and never persist raw decoded bytes.
        if decoded.is_empty() || decoded.ends_with(b"\n") {
            if !decoded.is_empty() {
                parse(&mut decoded.as_slice())?;
                decoded.clear();
            }
            committed = start + (length - reader.limit());
        }
    }
    Ok(committed)
}

#[cfg(test)]
mod tests {
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    use anyhow::Result;

    use super::*;

    #[test]
    fn jsonl_resume_after_restart_reads_only_complete_new_lines() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("active.jsonl");
        let prefix = b"{\"historical\":true}\n".repeat(50_000);
        let partial = b"{\"new\":true}";
        let mut file = File::create(&path)?;
        file.write_all(&prefix)?;
        file.write_all(partial)?;
        let previous_size = file.metadata()?.len();
        drop(file);

        let cursor = Log::open(&path, Format::Jsonl)?
            .parse(None, |reader, _| {
                let mut seen = Vec::new();
                reader.read_to_end(&mut seen)?;
                assert_eq!(seen, prefix);
                Ok(())
            })?
            .expect("plain-log cursor");
        assert_eq!(cursor.offset, prefix.len() as u64);
        let cursor = serde_json::from_slice(&serde_json::to_vec(&cursor)?)?;
        OpenOptions::new()
            .append(true)
            .open(&path)?
            .write_all(b"\n{\"another\":true}\n")?;

        let mut log = Log::open(&path, Format::Jsonl)?;
        assert!(log.can_resume(&cursor, previous_size)?);
        let mut seen = String::new();
        log.parse(Some(cursor), |reader, _| {
            reader.read_to_string(&mut seen)?;
            Ok(())
        })?;
        assert_eq!(seen, "{\"new\":true}\n{\"another\":true}\n");
        Ok(())
    }

    #[test]
    fn growth_after_a_rewrite_is_not_an_append() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("rewritten.jsonl");
        let initial = b"{\"workspace\":\"/first\"}\n";
        fs::write(&path, initial)?;
        let cursor = Log::open(&path, Format::Jsonl)?
            .parse(None, |_, _| Ok(()))?
            .expect("plain-log cursor");

        // The replacement stays at the same path and is larger than before.
        fs::write(&path, b"{\"workspace\":\"/other\"}\n{\"new\":true}\n")?;
        let mut rewritten = Log::open(&path, Format::Jsonl)?;
        assert!(!rewritten.can_resume(&cursor, initial.len() as u64)?);
        Ok(())
    }
}
